//! WebSocket and HTTP server for OpenNote Ultra-Low-Latency Vector Mirroring.

use std::io;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Message};

use crate::note::{Note, NoteState};
use crate::protocol::{
    hash_pin, CameraPayload, DocumentSyncPayload, DrawingPayload, LaserPointerPayload, Packet,
    StrokeEndPayload, StrokeLivePayload,
};

pub const DEFAULT_PORT: u16 = 38400;
pub const BROADCAST_CAPACITY: usize = 1024;
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const REBIND_EVERY: Duration = Duration::from_millis(500);
/// How often a viewer's note is compared with the device's (a stroke's end asks at once).
const NOTE_EVERY: Duration = Duration::from_millis(100);
/// A viewer hears at least this often that the device is there (viewer.html `SILENCE_MS`).
const ALIVE_EVERY: Duration = Duration::from_secs(2);
/// More cameras than this waiting for a slow viewer: only the newest goes.
const CAMERAS_WAITING: usize = 4;
/// Wrong PINs one address may try before it is refused for `REFUSED_FOR` (the PIN is 6 digits:
/// without this a program on the same Wi-Fi tries them all).
const WRONG_PINS: u32 = 10;
const REFUSED_FOR: Duration = Duration::from_secs(600);
/// Why a viewer was refused (WebSocket close codes; viewer.html).
const CLOSE_WRONG_PIN: u16 = 4001;
const CLOSE_TOO_MANY: u16 = 4002;

/// The note as the device shows it now, None before it shows one.
pub type NoteProvider = Arc<dyn Fn() -> Option<Note> + Send + Sync>;
/// A picture's file for a viewer: its key and the width wanted (px), its media type and bytes.
pub type PictureProvider = Arc<dyn Fn(u64, u32) -> Option<(&'static str, Vec<u8>)> + Send + Sync>;

/// What the viewers are told as it happens; the note itself each connection reads when it can send
/// it (NoteState), so a slow viewer gets the newest note and never a queue of old ones.
#[derive(Clone)]
enum Event {
    Packet(Bytes),
    Camera(Bytes),
    End(StrokeEndPayload),
}

#[derive(Clone)]
pub struct MirrorBroadcaster {
    pin: Arc<String>,
    expected_hash: Arc<[u8; 16]>,
    tx: broadcast::Sender<Event>,
    active_clients: Arc<AtomicUsize>,
    cached_camera: Arc<RwLock<Option<Bytes>>>,
    note_provider: Arc<RwLock<Option<NoteProvider>>>,
    picture_provider: Arc<RwLock<Option<PictureProvider>>>,
    /// Wrong PINs by address, and when the last came.
    wrong: Arc<Mutex<HashMap<IpAddr, (u32, Instant)>>>,
    /// Asks the server to listen anew (`wake`).
    rebind: Arc<tokio::sync::Notify>,
}

impl MirrorBroadcaster {
    pub fn new(pin: impl Into<String>) -> Self {
        let pin = pin.into();
        let expected_hash = hash_pin(&pin);
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        MirrorBroadcaster {
            pin: Arc::new(pin),
            expected_hash: Arc::new(expected_hash),
            tx,
            active_clients: Arc::new(AtomicUsize::new(0)),
            cached_camera: Arc::new(RwLock::new(None)),
            note_provider: Arc::new(RwLock::new(None)),
            picture_provider: Arc::new(RwLock::new(None)),
            wrong: Arc::default(),
            rebind: Arc::new(tokio::sync::Notify::new()),
        }
    }

    /// A random 6-digit PIN (from the system's random numbers, which seed the standard hasher).
    pub fn generate_random_pin() -> String {
        use std::hash::{BuildHasher, Hasher};
        let r = std::collections::hash_map::RandomState::new().build_hasher().finish();
        (100_000 + r % 900_000).to_string()
    }

    /// Whether `ip` may come in with this PIN's hash: Err with the reason (a close code).
    fn admit(&self, ip: IpAddr, hash: &[u8; 16]) -> Result<(), u16> {
        let mut wrong = self.wrong.lock().unwrap_or_else(|e| e.into_inner());
        wrong.retain(|_, (_, at)| at.elapsed() < REFUSED_FOR);
        if wrong.get(&ip).is_some_and(|(n, _)| *n >= WRONG_PINS) {
            return Err(CLOSE_TOO_MANY);
        }
        if *hash == *self.expected_hash {
            wrong.remove(&ip);
            return Ok(());
        }
        let w = wrong.entry(ip).or_insert((0, Instant::now()));
        *w = (w.0 + 1, Instant::now());
        Err(CLOSE_WRONG_PIN)
    }

    pub fn pin(&self) -> &str {
        &self.pin
    }

    pub fn expected_hash(&self) -> [u8; 16] {
        *self.expected_hash
    }

    /// Whether a viewer that connects is sent a camera.
    pub fn has_camera(&self) -> bool {
        self.cached_camera.read().is_ok_and(|c| c.is_some())
    }

    pub fn client_count(&self) -> usize {
        self.active_clients.load(Ordering::Relaxed)
    }

    pub fn receiver_count(&self) -> usize {
        self.tx.receiver_count()
    }

    pub fn set_note_provider(&self, provider: NoteProvider) {
        if let Ok(mut p) = self.note_provider.write() {
            *p = Some(provider);
        }
    }

    pub fn set_picture_provider(&self, provider: PictureProvider) {
        if let Ok(mut p) = self.picture_provider.write() {
            *p = Some(provider);
        }
    }

    /// Listens anew on the same port: iOS takes a suspended app's listening socket away (the
    /// device locked, another app in front), and nobody could connect after coming back.
    pub fn wake(&self) {
        self.rebind.notify_one();
    }

    fn note(&self) -> Option<Note> {
        let provider = self.note_provider.read().ok()?.clone()?;
        provider()
    }

    fn tell(&self, event: Event) {
        // Nobody listening is no error.
        let _ = self.tx.send(event);
    }

    /// The camera to the viewers, and kept for those that connect later.
    pub fn broadcast_camera(&self, payload: CameraPayload) {
        let encoded = Packet::Camera(payload).encode();
        if let Ok(mut cache) = self.cached_camera.write() {
            *cache = Some(encoded.clone());
        }
        self.tell(Event::Camera(encoded));
    }

    /// The line being written.
    pub fn broadcast_live(&self, payload: StrokeLivePayload) {
        if self.receiver_count() > 0 {
            self.tell(Event::Packet(Packet::StrokeLive(payload).encode()));
        }
    }

    /// A live line's end: unless it is dropped, each viewer is sent the note first.
    pub fn broadcast_end(&self, payload: StrokeEndPayload) {
        self.tell(Event::End(payload));
    }

    pub fn broadcast_drawing(&self, payload: DrawingPayload) {
        if self.receiver_count() > 0 {
            self.tell(Event::Packet(Packet::Drawing(payload).encode()));
        }
    }

    pub fn broadcast_laser(&self, payload: LaserPointerPayload) {
        if self.receiver_count() > 0 {
            self.tell(Event::Packet(Packet::LaserPointer(payload).encode()));
        }
    }

    /// Binds a TCP listener on `addr`. If `addr.port()` is busy, tries `port + 1` up to `port + 50`.
    pub async fn bind_listener(mut addr: SocketAddr) -> io::Result<(TcpListener, SocketAddr)> {
        let initial_port = addr.port();
        for offset in 0..50 {
            let port = initial_port.saturating_add(offset);
            addr.set_port(port);
            match TcpListener::bind(addr).await {
                Ok(listener) => {
                    let local_addr = listener.local_addr()?;
                    return Ok((listener, local_addr));
                }
                Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            format!(
                "All ports in range {initial_port}..{} are busy",
                initial_port + 50
            ),
        ))
    }

    /// Serves on `addr`. Automatically moves to another port if busy.
    pub async fn serve(self, addr: SocketAddr) -> io::Result<()> {
        let (listener, local_addr) = Self::bind_listener(addr).await?;
        println!(
            "OpenNote Mirror server listening on http://{local_addr}/?pin={}",
            self.pin
        );
        self.serve_listener(listener).await
    }

    /// Serves incoming connections on an already bound `TcpListener`.
    pub async fn serve_listener(self, listener: TcpListener) -> io::Result<()> {
        let addr = listener.local_addr()?;
        let mut listener = listener;
        loop {
            let accepted = tokio::select! {
                a = listener.accept() => a.ok(),
                _ = self.rebind.notified() => None,
            };
            let Some((stream, peer_addr)) = accepted else {
                drop(listener);
                listener = loop {
                    match TcpListener::bind(addr).await {
                        Ok(l) => break l,
                        Err(_) => tokio::time::sleep(REBIND_EVERY).await,
                    }
                };
                continue;
            };
            let _ = stream.set_nodelay(true);

            let broadcaster = self.clone();
            tokio::spawn(async move {
                if let Err(e) = broadcaster.handle_connection(stream, peer_addr).await {
                    eprintln!("Mirror connection error from {peer_addr}: {e}");
                }
            });
        }
    }

    /// The answer to a GET of `target`: a picture of the note (`/pic/<key in hex>?w=<px>&pin=<pin>`,
    /// only with the cast's PIN), else the viewer's page.
    async fn answer(&self, target: &str, ip: IpAddr) -> (&'static str, &'static str, Vec<u8>) {
        const TEXT: &str = "text/plain; charset=utf-8";
        let Some(rest) = target.strip_prefix("/pic/") else {
            return ("200 OK", "text/html; charset=utf-8", include_bytes!("viewer.html").to_vec());
        };
        let (key, query) = rest.split_once('?').unwrap_or((rest, ""));
        let param = |name: &str| query.split('&').find_map(|q| q.strip_prefix(name)?.strip_prefix('='));
        if !param("pin").is_some_and(|p| self.admit(ip, &hash_pin(p)).is_ok()) {
            return ("403 Forbidden", TEXT, Vec::new());
        }
        let width = param("w").and_then(|w| w.parse().ok()).unwrap_or(1024u32).clamp(1, 4096);
        let provider = self.picture_provider.read().ok().and_then(|p| p.clone());
        let found = match (provider, u64::from_str_radix(key, 16)) {
            (Some(f), Ok(key)) => tokio::task::spawn_blocking(move || f(key, width)).await.ok().flatten(),
            _ => None,
        };
        match found {
            Some((kind, bytes)) => ("200 OK", kind, bytes),
            None => ("404 Not Found", TEXT, Vec::new()),
        }
    }

    async fn handle_connection(
        &self,
        stream: TcpStream,
        peer_addr: SocketAddr,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let _ = stream.set_nodelay(true);

        // Peek initial bytes to distinguish HTTP GET from WebSocket upgrade
        let mut peek_buf = [0u8; 1024];
        let peek_res = tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.peek(&mut peek_buf)).await;
        let peek_len = match peek_res {
            Ok(Ok(n)) if n > 0 => n,
            _ => return Ok(()),
        };

        let req_header = String::from_utf8_lossy(&peek_buf[..peek_len]).to_lowercase();

        // If not a WebSocket upgrade, serve embedded HTML5 zero-install viewer
        if !req_header.contains("upgrade: websocket") {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut stream = stream;
            // The request is read before the answer (it was only peeked): a socket closed with
            // bytes unread sends a reset, which browsers show as "The connection was reset"
            // instead of the page (3.0.1-3.0.5: casting never opened).
            let mut seen: Vec<u8> = Vec::with_capacity(1024);
            let mut buf = [0u8; 1024];
            let _ = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
                while !seen.windows(4).any(|w| w == b"\r\n\r\n") && seen.len() < 64 * 1024 {
                    match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => seen.extend_from_slice(&buf[..n]),
                    }
                }
            })
            .await;
            let request = String::from_utf8_lossy(&seen);
            let target = request.split_whitespace().nth(1).unwrap_or("/").to_string();
            let (status, kind, body) = self.answer(&target, peer_addr.ip()).await;
            let head = format!(
                "HTTP/1.1 {status}\r\n\
                 Content-Type: {kind}\r\n\
                 Content-Length: {}\r\n\
                 X-Content-Type-Options: nosniff\r\n\
                 Cache-Control: no-store\r\n\
                 Connection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.flush().await;
            // A clean end of the answer (FIN), not a drop.
            let _ = stream.shutdown().await;
            return Ok(());
        }

        // Upgrade to WebSocket
        let ws_stream = tokio_tungstenite::accept_async(stream).await?;
        let (mut ws_sink, mut ws_src) = ws_stream.split();

        // Wait up to HANDSHAKE_TIMEOUT for Handshake packet (0x01)
        let handshake_res = tokio::time::timeout(HANDSHAKE_TIMEOUT, ws_src.next()).await;
        let first_msg = match handshake_res {
            Ok(Some(Ok(Message::Binary(bin)))) => bin,
            _ => {
                let _ = ws_sink.send(Message::Close(None)).await;
                return Ok(());
            }
        };

        let handshake_packet = match Packet::decode(&first_msg) {
            Ok(Packet::Handshake(h)) => h,
            _ => {
                let _ = ws_sink.send(Message::Close(None)).await;
                return Ok(());
            }
        };

        if let Err(code) = self.admit(peer_addr.ip(), &handshake_packet.auth_token_hash) {
            let frame = CloseFrame { code: CloseCode::from(code), reason: "".into() };
            let _ = ws_sink.send(Message::Close(Some(frame))).await;
            // Until the viewer has read why.
            let _ = tokio::time::timeout(HANDSHAKE_TIMEOUT, async { while ws_src.next().await.is_some_and(|m| m.is_ok()) {} }).await;
            return Ok(());
        }

        let mut rx = self.tx.subscribe();
        let _here = Here::new(&self.active_clients);
        let mut state = NoteState::default();
        // Live lines that end once the viewer has the note that holds them.
        let mut ending: Vec<StrokeEndPayload> = Vec::new();
        let mut note_due = true;
        let mut look = tokio::time::interval(NOTE_EVERY);
        look.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut alive = tokio::time::interval(ALIVE_EVERY);
        let cached = |s: &Self| s.cached_camera.read().ok().and_then(|c| c.clone()).map(Event::Camera);
        let mut events: Vec<Event> = cached(self).into_iter().collect();

        loop {
            if !note_due && events.is_empty() {
                tokio::select! {
                    biased;
                    msg = ws_src.next() => match msg {
                        Some(Ok(Message::Ping(p))) => ws_sink.send(Message::Pong(p)).await?,
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Ok(()),
                        _ => {} // viewers only watch
                    },
                    event = rx.recv() => match event {
                        Ok(e) => events.push(e),
                        Err(broadcast::error::RecvError::Lagged(_)) => events.extend(cached(self)),
                        Err(broadcast::error::RecvError::Closed) => return Ok(()),
                    },
                    _ = look.tick() => note_due = true,
                    _ = alive.tick() => ws_sink.send(Message::Binary(Packet::Alive.encode().to_vec())).await?,
                }
            }
            // All that waits, before the note's next piece.
            loop {
                match rx.try_recv() {
                    Ok(e) => events.push(e),
                    Err(broadcast::error::TryRecvError::Lagged(_)) => events.extend(cached(self)),
                    Err(_) => break,
                }
            }
            let cameras = events.iter().filter(|e| matches!(e, Event::Camera(_))).count();
            let newest = events.iter().rposition(|e| matches!(e, Event::Camera(_)));
            for (i, event) in events.drain(..).enumerate() {
                let bytes = match event {
                    Event::Camera(_) if cameras > CAMERAS_WAITING && Some(i) != newest => continue,
                    Event::Camera(b) | Event::Packet(b) => b,
                    Event::End(e) if e.dropped => Packet::StrokeEnd(e).encode(),
                    Event::End(e) => {
                        ending.push(e);
                        note_due = true;
                        continue;
                    }
                };
                ws_sink.feed(Message::Binary(bytes.to_vec())).await?;
            }
            if note_due {
                let (message, more) = state.next(self.note());
                if let Some(raw_scene) = message {
                    let packet = Packet::DocumentSync(DocumentSyncPayload { raw_scene });
                    ws_sink.feed(Message::Binary(packet.encode().to_vec())).await?;
                }
                note_due = more;
                if !more {
                    for e in ending.drain(..) {
                        ws_sink.feed(Message::Binary(Packet::StrokeEnd(e).encode().to_vec())).await?;
                    }
                }
            }
            ws_sink.flush().await?;
        }
    }
}

/// One viewer counted while it is connected, however its connection ends.
struct Here(Arc<AtomicUsize>);

impl Here {
    fn new(count: &Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::SeqCst);
        Here(count.clone())
    }
}

impl Drop for Here {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::*;
    use std::net::Ipv4Addr;

    /// A browser opening the cast's URL gets the whole viewer page and a clean close. 3.0.5 only
    /// peeked at the request: closing with it unread sent a TCP reset, and Firefox showed "The
    /// connection was reset" instead of the page.
    #[tokio::test]
    async fn a_browser_gets_the_viewer_page() {
        let broadcaster = MirrorBroadcaster::new("9000");
        let (listener, addr) =
            MirrorBroadcaster::bind_listener(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                .await
                .expect("bind ephemeral");
        tokio::spawn(async move {
            let _ = broadcaster.serve_listener(listener).await;
        });
        let page = tokio::task::spawn_blocking(move || {
            use std::io::{Read, Write};
            let mut tcp = std::net::TcpStream::connect(addr).expect("connect");
            tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let req = format!(
                "GET /?pin=9000 HTTP/1.1\r\nHost: {addr}\r\nUser-Agent: Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0\r\nAccept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8\r\nAccept-Language: en-US,en;q=0.5\r\nAccept-Encoding: gzip, deflate\r\nConnection: keep-alive\r\nUpgrade-Insecure-Requests: 1\r\nPriority: u=0, i\r\n\r\n"
            );
            tcp.write_all(req.as_bytes()).unwrap();
            let mut out = Vec::new();
            tcp.read_to_end(&mut out).map(|_| out)
        })
        .await
        .unwrap()
        .expect("the page, then a clean close (no reset)");
        let text = String::from_utf8_lossy(&page);
        assert!(text.starts_with("HTTP/1.1 200 OK"), "{}", &text[..text.len().min(200)]);
        let body = text.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
        assert_eq!(body.len(), include_str!("viewer.html").len(), "the whole viewer page");
    }

    async fn get(addr: SocketAddr, target: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).into_owned()
    }

    #[tokio::test]
    async fn pictures_are_served_with_the_pin_only_and_a_woken_server_listens_again() {
        let b = MirrorBroadcaster::new("4321");
        b.set_picture_provider(Arc::new(|key, w| (key == 0x1f).then(|| ("image/png", format!("pic {w}").into_bytes()))));
        let (listener, addr) = MirrorBroadcaster::bind_listener("127.0.0.1:0".parse().unwrap()).await.unwrap();
        tokio::spawn(b.clone().serve_listener(listener));
        let ok = get(addr, "/pic/1f?w=512&pin=4321").await;
        assert!(ok.starts_with("HTTP/1.1 200") && ok.contains("image/png") && ok.ends_with("pic 512"), "{ok}");
        assert!(get(addr, "/pic/1f?w=512&pin=1111").await.starts_with("HTTP/1.1 403"));
        assert!(get(addr, "/pic/1f").await.starts_with("HTTP/1.1 403"));
        assert!(get(addr, "/pic/20?pin=4321").await.starts_with("HTTP/1.1 404"));
        b.wake();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(get(addr, "/?pin=4321").await.contains("<title>OpenNote"));
    }

    #[tokio::test]
    async fn server_handshake_and_broadcast() {
        let broadcaster = MirrorBroadcaster::new("8492");
        let (listener, addr) =
            MirrorBroadcaster::bind_listener(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                .await
                .expect("bind ephemeral");

        let b_clone = broadcaster.clone();
        tokio::spawn(async move {
            let _ = b_clone.serve_listener(listener).await;
        });

        // Connect as client via WebSocket
        let ws_url = format!("ws://{addr}/ws");
        let (ws_stream, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .expect("connect");
        let (mut sink, mut src) = ws_stream.split();

        // Send Handshake
        let handshake = Packet::Handshake(HandshakePayload {
            client_version: 1,
            display_dpi: 96.0,
            auth_token_hash: hash_pin("8492"),
        });
        sink.send(Message::Binary(handshake.encode().to_vec()))
            .await
            .expect("send handshake");

        // Broadcast a camera packet
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(broadcaster.client_count(), 1);

        let cam = CameraPayload {
            timestamp_us: 1000,
            x: 50.0,
            y: 50.0,
            zoom: 1.0,
            rotation: 0.0,
            flags: 0,
        };
        broadcaster.broadcast_camera(cam);

        assert_eq!(next_packet(&mut src, |p| matches!(p, Packet::Camera(_))).await, Packet::Camera(cam));
    }

    type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;
    type Source = futures_util::stream::SplitStream<Socket>;

    async fn next_packet(src: &mut Source, wanted: impl Fn(&Packet) -> bool) -> Packet {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Message::Binary(b) = src.next().await.expect("open").expect("ok") {
                    let p = Packet::decode(&b).expect("decode");
                    if wanted(&p) {
                        return p;
                    }
                }
            }
        })
        .await
        .expect("the packet in time")
    }

    async fn join(addr: SocketAddr, pin: &str) -> (futures_util::stream::SplitSink<Socket, Message>, Source) {
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws")).await.expect("connect");
        let (mut sink, src) = ws.split();
        let hello = Packet::Handshake(HandshakePayload { client_version: 1, display_dpi: 96.0, auth_token_hash: hash_pin(pin) });
        sink.send(Message::Binary(hello.encode().to_vec())).await.expect("send");
        (sink, src)
    }

    async fn serving(pin: &str) -> (MirrorBroadcaster, SocketAddr) {
        let b = MirrorBroadcaster::new(pin);
        let (listener, addr) = MirrorBroadcaster::bind_listener("127.0.0.1:0".parse().unwrap()).await.unwrap();
        tokio::spawn(b.clone().serve_listener(listener));
        (b, addr)
    }

    /// A line that ends goes only after the note that holds its stroke: until 3.2.4 it went with the
    /// next note, whichever that was, and the ink blinked on the PC at every lift.
    #[tokio::test]
    async fn a_live_line_ends_after_the_note_that_holds_it() {
        let (b, addr) = serving("123456").await;
        let version = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let v = version.clone();
        b.set_note_provider(Arc::new(move || {
            let version = v.load(Ordering::SeqCst);
            let ink: crate::note::Ink = Arc::new(move || [vec![version as u8; 24], Vec::new(), Vec::new()]);
            Some(Note { head: vec![0; 28], pages: vec![crate::note::NotePage { id: "a".into(), place: Vec::new(), version, ink }] })
        }));
        let (_sink, mut src) = join(addr, "123456").await;
        next_packet(&mut src, |p| matches!(p, Packet::DocumentSync(_))).await;
        version.store(2, Ordering::SeqCst);
        b.broadcast_end(StrokeEndPayload { stroke_id: 7, dropped: false });
        let first = next_packet(&mut src, |p| matches!(p, Packet::DocumentSync(_) | Packet::StrokeEnd(_))).await;
        assert!(matches!(first, Packet::DocumentSync(_)), "{first:?}");
        next_packet(&mut src, |p| matches!(p, Packet::StrokeEnd(_))).await;
        // Dropped: at once, with no note.
        b.broadcast_end(StrokeEndPayload { stroke_id: 8, dropped: true });
        let next = next_packet(&mut src, |p| !matches!(p, Packet::Alive)).await;
        assert_eq!(next, Packet::StrokeEnd(StrokeEndPayload { stroke_id: 8, dropped: true }));
    }

    #[tokio::test]
    async fn guessing_the_pin_is_stopped_and_the_viewer_told_why() {
        let (b, addr) = serving("123456").await;
        let refused = |pin: &'static str| async move {
            let (_sink, mut src) = join(addr, pin).await;
            match tokio::time::timeout(Duration::from_secs(2), src.next()).await {
                Ok(Some(Ok(Message::Close(Some(f))))) => u16::from(f.code),
                other => panic!("expected a refusal, got {other:?}"),
            }
        };
        for _ in 0..WRONG_PINS - 1 {
            assert_eq!(refused("000000").await, CLOSE_WRONG_PIN);
        }
        // Pictures count as well, and a right PIN starts the count again.
        assert!(get(addr, "/pic/1?pin=123456").await.starts_with("HTTP/1.1 404"));
        for _ in 0..WRONG_PINS {
            assert!(get(addr, "/pic/1?pin=1").await.starts_with("HTTP/1.1 403"));
        }
        assert_eq!(refused("123456").await, CLOSE_TOO_MANY);
        assert!(b.admit("10.0.0.9".parse().unwrap(), &hash_pin("123456")).is_ok(), "others still come in");
    }

    #[tokio::test]
    async fn wrong_pin_is_rejected() {
        let broadcaster = MirrorBroadcaster::new("8492");
        let (listener, addr) =
            MirrorBroadcaster::bind_listener(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                .await
                .expect("bind ephemeral");

        let b_clone = broadcaster.clone();
        tokio::spawn(async move {
            let _ = b_clone.serve_listener(listener).await;
        });

        let ws_url = format!("ws://{addr}/ws");
        let (ws_stream, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .expect("connect");
        let (mut sink, mut src) = ws_stream.split();

        // Send Handshake with wrong PIN
        let bad_handshake = Packet::Handshake(HandshakePayload {
            client_version: 1,
            display_dpi: 96.0,
            auth_token_hash: hash_pin("0000"),
        });
        sink.send(Message::Binary(bad_handshake.encode().to_vec()))
            .await
            .expect("send bad handshake");

        // Server should close connection
        let next_msg = tokio::time::timeout(Duration::from_secs(2), src.next()).await;
        match next_msg {
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) => {} // Correctly rejected
            Ok(other) => panic!("expected close or None, got {other:?}"),
            Err(_) => panic!("timed out waiting for rejection"),
        }
    }
}
