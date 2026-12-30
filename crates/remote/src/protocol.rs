//! Binary Wire Protocol for OpenNote Ultra-Low-Latency Vector Mirroring.
//!
//! Little-endian 8-byte header followed by binary payload.

use bytes::{BufMut, Bytes, BytesMut};

pub const MAGIC: u16 = 0x4F4E; // "ON" in LE: [0x4E, 0x4F]
/// 2 (3.2.5): the live line as the device draws it, the note sent page by page as it changes.
pub const PROTOCOL_VERSION: u8 = 0x02;
pub const HEADER_LEN: usize = 8;
pub const MAX_PAYLOAD_LEN: usize = 16 * 1024 * 1024; // 16 MB

pub const FNV_OFFSET_BASIS: u128 = 0x6c62272e07bb014262b821756295c58d;
pub const FNV_PRIME: u128 = 0x0000000001000000000000000000013b;

/// 128-bit FNV-1a PIN hash (encoded as little-endian 16 bytes).
pub fn hash_pin(pin: &str) -> [u8; 16] {
    let mut hash = FNV_OFFSET_BASIS;
    for &b in pin.as_bytes() {
        hash ^= b as u128;
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash.to_le_bytes()
}

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum ProtocolError {
    #[error("Truncated header: expected 8 bytes, got {0}")]
    TruncatedHeader(usize),
    #[error("Invalid magic: expected 0x4F4E, got 0x{0:04X}")]
    InvalidMagic(u16),
    #[error("Invalid version: expected 2, got {0}")]
    InvalidVersion(u8),
    #[error("Unknown message type: 0x{0:02X}")]
    UnknownMsgType(u8),
    #[error("Payload too large: {0} bytes (max 16 MB)")]
    PayloadTooLarge(u32),
    #[error("Truncated payload: expected {expected} bytes, got {got}")]
    TruncatedPayload { expected: usize, got: usize },
    #[error("Trailing garbage: {0} bytes")]
    TrailingBytes(usize),
    #[error("Invalid UTF-8 in string field: {0}")]
    InvalidUtf8(String),
    #[error("Decompression failed: {0}")]
    DecompressError(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MsgType {
    Handshake = 0x01,
    Camera = 0x02,
    StrokeLive = 0x03,
    StrokeEnd = 0x04,
    LaserPointer = 0x05,
    DocumentSync = 0x06,
    Drawing = 0x07,
    Alive = 0x08,
}

impl TryFrom<u8> for MsgType {
    type Error = ProtocolError;
    fn try_from(val: u8) -> Result<Self, Self::Error> {
        match val {
            0x01 => Ok(MsgType::Handshake),
            0x02 => Ok(MsgType::Camera),
            0x03 => Ok(MsgType::StrokeLive),
            0x04 => Ok(MsgType::StrokeEnd),
            0x05 => Ok(MsgType::LaserPointer),
            0x06 => Ok(MsgType::DocumentSync),
            0x07 => Ok(MsgType::Drawing),
            0x08 => Ok(MsgType::Alive),
            other => Err(ProtocolError::UnknownMsgType(other)),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct HandshakePayload {
    pub client_version: u32,
    pub display_dpi: f32,
    pub auth_token_hash: [u8; 16],
}

pub const CAMERA_FLAG_IN_MOTION: u32 = 1 << 0;
pub const CAMERA_FLAG_MOMENTUM_GLIDE: u32 = 1 << 1;
/// Clean presentation: the viewer shows the note alone, without its HUD (the device keeps its own UI).
pub const CAMERA_FLAG_CLEAN: u32 = 1 << 2;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CameraPayload {
    pub timestamp_us: u64,
    pub x: f32,
    pub y: f32,
    pub zoom: f32,
    pub rotation: f32,
    pub flags: u32,
}

/// The line being written, as the device draws it (crates/native live.rs `update`): its points from
/// `base` on (surface px: x, y, radius), of which the first `fresh` are settled and the rest still
/// changing. A viewer keeps `base + fresh` points and replaces the rest with each packet.
#[derive(Clone, Debug, PartialEq)]
pub struct StrokeLivePayload {
    pub stroke_id: u32,
    /// The pen has left the glass: this is the finished line, whole.
    pub lifted: bool,
    /// 0xRRGGBBAA.
    pub color_rgba: u32,
    pub base: u32,
    pub fresh: u32,
    pub points: Vec<[f32; 3]>,
}

/// A live line (or the drawing, id `DRAWING_ID`) goes: at once (`dropped`), or once the viewer shows the note as it was last sent, which holds it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StrokeEndPayload {
    pub stroke_id: u32,
    pub dropped: bool,
}
pub const DRAWING_ID: u32 = 0;

/// A shape, snapped stroke or lasso being drawn, whole: src/ink/inkRecorder.ts's commands, whose
/// view units are `o + surface px * k`.
#[derive(Clone, Debug, PartialEq)]
pub struct DrawingPayload {
    pub ox: f32,
    pub oy: f32,
    pub k: f32,
    pub commands: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LaserPointerPayload {
    pub x: f32,
    pub y: f32,
    pub intensity: f32,
    pub color_rgba: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DocumentSyncPayload {
    pub raw_scene: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Packet {
    Handshake(HandshakePayload),
    Camera(CameraPayload),
    StrokeLive(StrokeLivePayload),
    StrokeEnd(StrokeEndPayload),
    LaserPointer(LaserPointerPayload),
    DocumentSync(DocumentSyncPayload),
    Drawing(DrawingPayload),
    /// The connection lives (a still note sends nothing else).
    Alive,
}

/// A packet's header: magic, version, kind, the payload's length.
fn header(buf: &mut BytesMut, msg_type: u8, payload_len: usize) {
    buf.reserve(HEADER_LEN + payload_len);
    buf.put_u16_le(MAGIC);
    buf.put_u8(PROTOCOL_VERSION);
    buf.put_u8(msg_type);
    buf.put_u32_le(payload_len as u32);
}

impl Packet {
    pub fn msg_type(&self) -> MsgType {
        match self {
            Packet::Handshake(_) => MsgType::Handshake,
            Packet::Camera(_) => MsgType::Camera,
            Packet::StrokeLive(_) => MsgType::StrokeLive,
            Packet::StrokeEnd(_) => MsgType::StrokeEnd,
            Packet::LaserPointer(_) => MsgType::LaserPointer,
            Packet::DocumentSync(_) => MsgType::DocumentSync,
            Packet::Drawing(_) => MsgType::Drawing,
            Packet::Alive => MsgType::Alive,
        }
    }

    pub fn encode(&self) -> Bytes {
        let mut buf = BytesMut::with_capacity(128);
        self.encode_into(&mut buf);
        buf.freeze()
    }

    pub fn encode_into(&self, buf: &mut BytesMut) {
        let msg_type = self.msg_type() as u8;

        match self {
            Packet::Handshake(p) => {
                header(buf, msg_type, 24);
                buf.put_u32_le(p.client_version);
                buf.put_f32_le(p.display_dpi);
                buf.put_slice(&p.auth_token_hash);
            }
            Packet::Camera(p) => {
                header(buf, msg_type, 28);
                buf.put_u64_le(p.timestamp_us);
                buf.put_f32_le(p.x);
                buf.put_f32_le(p.y);
                buf.put_f32_le(p.zoom);
                buf.put_f32_le(p.rotation);
                buf.put_u32_le(p.flags);
            }
            Packet::StrokeLive(p) => {
                header(buf, msg_type, 17 + p.points.len() * 12);
                buf.put_u32_le(p.stroke_id);
                buf.put_u8(p.lifted as u8);
                buf.put_u32_le(p.color_rgba);
                buf.put_u32_le(p.base);
                buf.put_u32_le(p.fresh);
                for v in p.points.iter().flatten() {
                    buf.put_f32_le(*v);
                }
            }
            Packet::StrokeEnd(p) => {
                header(buf, msg_type, 5);
                buf.put_u32_le(p.stroke_id);
                buf.put_u8(p.dropped as u8);
            }
            Packet::Drawing(p) => {
                header(buf, msg_type, 12 + p.commands.len());
                buf.put_f32_le(p.ox);
                buf.put_f32_le(p.oy);
                buf.put_f32_le(p.k);
                buf.put_slice(p.commands.as_bytes());
            }
            Packet::Alive => header(buf, msg_type, 0),
            Packet::LaserPointer(p) => {
                header(buf, msg_type, 16);
                buf.put_f32_le(p.x);
                buf.put_f32_le(p.y);
                buf.put_f32_le(p.intensity);
                buf.put_u32_le(p.color_rgba);
            }
            Packet::DocumentSync(p) => {
                let compressed = lz4_flex::compress_prepend_size(&p.raw_scene);
                header(buf, msg_type, compressed.len());
                buf.put_slice(&compressed);
            }
        }
    }

    pub fn decode(input: &[u8]) -> Result<Self, ProtocolError> {
        if input.len() < HEADER_LEN {
            return Err(ProtocolError::TruncatedHeader(input.len()));
        }

        let magic = u16::from_le_bytes([input[0], input[1]]);
        if magic != MAGIC {
            return Err(ProtocolError::InvalidMagic(magic));
        }

        let version = input[2];
        if version != PROTOCOL_VERSION {
            return Err(ProtocolError::InvalidVersion(version));
        }

        let msg_type = MsgType::try_from(input[3])?;
        let payload_len = u32::from_le_bytes([input[4], input[5], input[6], input[7]]) as usize;

        if payload_len > MAX_PAYLOAD_LEN {
            return Err(ProtocolError::PayloadTooLarge(payload_len as u32));
        }

        let total_expected = HEADER_LEN + payload_len;
        if input.len() < total_expected {
            return Err(ProtocolError::TruncatedPayload {
                expected: total_expected,
                got: input.len(),
            });
        }
        if input.len() > total_expected {
            return Err(ProtocolError::TrailingBytes(input.len() - total_expected));
        }

        let p = &input[HEADER_LEN..total_expected];

        match msg_type {
            MsgType::Handshake => {
                if p.len() != 24 {
                    return Err(ProtocolError::TruncatedPayload {
                        expected: 24,
                        got: p.len(),
                    });
                }
                let client_version = u32::from_le_bytes([p[0], p[1], p[2], p[3]]);
                let display_dpi = f32::from_le_bytes([p[4], p[5], p[6], p[7]]);
                let mut auth_token_hash = [0u8; 16];
                auth_token_hash.copy_from_slice(&p[8..24]);
                Ok(Packet::Handshake(HandshakePayload {
                    client_version,
                    display_dpi,
                    auth_token_hash,
                }))
            }
            MsgType::Camera => {
                if p.len() != 28 {
                    return Err(ProtocolError::TruncatedPayload {
                        expected: 28,
                        got: p.len(),
                    });
                }
                let timestamp_us =
                    u64::from_le_bytes([p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7]]);
                let x = f32::from_le_bytes([p[8], p[9], p[10], p[11]]);
                let y = f32::from_le_bytes([p[12], p[13], p[14], p[15]]);
                let zoom = f32::from_le_bytes([p[16], p[17], p[18], p[19]]);
                let rotation = f32::from_le_bytes([p[20], p[21], p[22], p[23]]);
                let flags = u32::from_le_bytes([p[24], p[25], p[26], p[27]]);
                Ok(Packet::Camera(CameraPayload {
                    timestamp_us,
                    x,
                    y,
                    zoom,
                    rotation,
                    flags,
                }))
            }
            MsgType::StrokeLive => {
                if p.len() < 17 || !(p.len() - 17).is_multiple_of(12) {
                    return Err(ProtocolError::TruncatedPayload {
                        expected: 17,
                        got: p.len(),
                    });
                }
                let u = |i: usize| u32::from_le_bytes([p[i], p[i + 1], p[i + 2], p[i + 3]]);
                let points = (17..p.len())
                    .step_by(12)
                    .map(|i| [u(i), u(i + 4), u(i + 8)].map(f32::from_bits))
                    .collect();
                Ok(Packet::StrokeLive(StrokeLivePayload {
                    stroke_id: u(0),
                    lifted: p[4] != 0,
                    color_rgba: u(5),
                    base: u(9),
                    fresh: u(13),
                    points,
                }))
            }
            MsgType::StrokeEnd => {
                if p.len() != 5 {
                    return Err(ProtocolError::TruncatedPayload {
                        expected: 5,
                        got: p.len(),
                    });
                }
                Ok(Packet::StrokeEnd(StrokeEndPayload {
                    stroke_id: u32::from_le_bytes([p[0], p[1], p[2], p[3]]),
                    dropped: p[4] != 0,
                }))
            }
            MsgType::Drawing => {
                if p.len() < 12 {
                    return Err(ProtocolError::TruncatedPayload {
                        expected: 12,
                        got: p.len(),
                    });
                }
                let f = |i: usize| f32::from_le_bytes([p[i], p[i + 1], p[i + 2], p[i + 3]]);
                Ok(Packet::Drawing(DrawingPayload {
                    ox: f(0),
                    oy: f(4),
                    k: f(8),
                    commands: std::str::from_utf8(&p[12..])
                        .map_err(|e| ProtocolError::InvalidUtf8(e.to_string()))?
                        .to_string(),
                }))
            }
            MsgType::Alive => Ok(Packet::Alive),
            MsgType::LaserPointer => {
                if p.len() != 16 {
                    return Err(ProtocolError::TruncatedPayload {
                        expected: 16,
                        got: p.len(),
                    });
                }
                let x = f32::from_le_bytes([p[0], p[1], p[2], p[3]]);
                let y = f32::from_le_bytes([p[4], p[5], p[6], p[7]]);
                let intensity = f32::from_le_bytes([p[8], p[9], p[10], p[11]]);
                let color_rgba = u32::from_le_bytes([p[12], p[13], p[14], p[15]]);
                Ok(Packet::LaserPointer(LaserPointerPayload {
                    x,
                    y,
                    intensity,
                    color_rgba,
                }))
            }
            MsgType::DocumentSync => {
                let raw_scene = lz4_flex::decompress_size_prepended(p)
                    .map_err(|e| ProtocolError::DecompressError(e.to_string()))?;
                Ok(Packet::DocumentSync(DocumentSyncPayload { raw_scene }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_pin_hash_8492() {
        let hash = hash_pin("8492");
        assert_eq!(hash.len(), 16);
        // Verify deterministic reproduction
        assert_eq!(hash, hash_pin("8492"));
        assert_ne!(hash, hash_pin("8493"));
    }

    #[test]
    fn roundtrip_handshake() {
        let packet = Packet::Handshake(HandshakePayload {
            client_version: 1,
            display_dpi: 264.0,
            auth_token_hash: hash_pin("8492"),
        });
        let encoded = packet.encode();
        assert_eq!(encoded.len(), HEADER_LEN + 24);
        let decoded = Packet::decode(&encoded).expect("decode handshake");
        assert_eq!(packet, decoded);
    }

    #[test]
    fn roundtrip_camera() {
        let packet = Packet::Camera(CameraPayload {
            timestamp_us: 1234567890123,
            x: 100.5,
            y: 250.25,
            zoom: 1.5,
            rotation: 0.05,
            flags: CAMERA_FLAG_IN_MOTION | CAMERA_FLAG_MOMENTUM_GLIDE,
        });
        let encoded = packet.encode();
        assert_eq!(encoded.len(), HEADER_LEN + 28);
        let decoded = Packet::decode(&encoded).expect("decode camera");
        assert_eq!(packet, decoded);
    }

    #[test]
    fn roundtrip_live_line_its_end_and_a_drawing() {
        for packet in [
            Packet::StrokeLive(StrokeLivePayload {
                stroke_id: 42,
                lifted: false,
                color_rgba: 0x1A2B3CFF,
                base: 7,
                fresh: 1,
                points: vec![[10.0, 20.0, 0.5], [12.0, 22.0, 0.8]],
            }),
            Packet::StrokeEnd(StrokeEndPayload { stroke_id: DRAWING_ID, dropped: true }),
            Packet::Drawing(DrawingPayload { ox: 1.0, oy: 2.0, k: 1.5, commands: "N,M,1,2,s".into() }),
            Packet::Alive,
        ] {
            assert_eq!(Packet::decode(&packet.encode()), Ok(packet));
        }
    }

    #[test]
    fn roundtrip_laser_pointer() {
        let packet = Packet::LaserPointer(LaserPointerPayload {
            x: 500.0,
            y: 400.0,
            intensity: 0.95,
            color_rgba: 0xFF0000FF,
        });
        let encoded = packet.encode();
        assert_eq!(encoded.len(), HEADER_LEN + 16);
        let decoded = Packet::decode(&encoded).expect("decode laser");
        assert_eq!(packet, decoded);
    }

    #[test]
    fn roundtrip_document_sync() {
        let raw = vec![0xAB, 0xCD, 0xEF, 0x01, 0x23, 0x45, 0x67, 0x89];
        let packet = Packet::DocumentSync(DocumentSyncPayload {
            raw_scene: raw.clone(),
        });
        let encoded = packet.encode();
        let decoded = Packet::decode(&encoded).expect("decode document sync");
        assert_eq!(packet, decoded);
    }

    #[test]
    fn rejection_cases() {
        // Truncated header
        assert_eq!(
            Packet::decode(&[0x4E, 0x4F, 0x02]),
            Err(ProtocolError::TruncatedHeader(3))
        );

        // Invalid magic
        assert_eq!(
            Packet::decode(&[0x00, 0x00, 0x01, 0x01, 0, 0, 0, 0]),
            Err(ProtocolError::InvalidMagic(0x0000))
        );

        // Invalid version
        assert_eq!(
            Packet::decode(&[0x4E, 0x4F, 0x99, 0x01, 0, 0, 0, 0]),
            Err(ProtocolError::InvalidVersion(0x99))
        );

        // Unknown msg type
        assert_eq!(
            Packet::decode(&[0x4E, 0x4F, 0x02, 0xFF, 0, 0, 0, 0]),
            Err(ProtocolError::UnknownMsgType(0xFF))
        );

        // Oversized payload
        let mut big = vec![0x4E, 0x4F, 0x02, 0x01];
        big.extend_from_slice(&(MAX_PAYLOAD_LEN as u32 + 1).to_le_bytes());
        assert_eq!(
            Packet::decode(&big),
            Err(ProtocolError::PayloadTooLarge(MAX_PAYLOAD_LEN as u32 + 1))
        );

        // Truncated payload
        let mut trunc = vec![0x4E, 0x4F, 0x02, 0x01, 24, 0, 0, 0];
        trunc.extend_from_slice(&[0u8; 10]); // only 10 bytes instead of 24
        assert_eq!(
            Packet::decode(&trunc),
            Err(ProtocolError::TruncatedPayload {
                expected: 32,
                got: 18
            })
        );

        // Trailing garbage bytes
        let mut extra = Packet::LaserPointer(LaserPointerPayload {
            x: 0.0,
            y: 0.0,
            intensity: 1.0,
            color_rgba: 0,
        })
        .encode()
        .to_vec();
        extra.push(0xDE);
        extra.push(0xAD);
        assert_eq!(Packet::decode(&extra), Err(ProtocolError::TrailingBytes(2)));

        // Invalid UTF-8 in a drawing
        let mut bad_utf8 = vec![0x4E, 0x4F, 0x02, 0x07, 14, 0, 0, 0];
        bad_utf8.extend_from_slice(&[0u8; 12]);
        bad_utf8.extend_from_slice(&[0xFF, 0xFE]);
        assert!(matches!(
            Packet::decode(&bad_utf8),
            Err(ProtocolError::InvalidUtf8(_))
        ));
    }
}
