//! Frames between the app and the helper, protocol version 1 (ADR 0004).
//!
//! Each frame is `kind: u8`, `length: u32` little-endian, then `length` bytes
//! of payload (at most [`MAX_PAYLOAD`]). Integers are little-endian. The same
//! kind number means different frames in the two directions.
//!
//! # Offsets
//!
//! Every byte the helper reads from the shell's PTY gets the next offset, a
//! `u64` that starts at 0 when the shell starts. Offsets count the raw bytes
//! of the PTY, before the app decodes, transcodes or hides anything (Shell
//! integration hides its own output only in the app). `Welcome::start`,
//! `oldest`, `next`, `HelperFrame::Output::offset` and `ClientFrame::Ack` are
//! all in this space. The app's own Terminal output offsets
//! (`terminal::OutputBuffer`) count the bytes it sends to the screen, after
//! transcoding and Shell integration hiding, so the two spaces differ for the
//! same output; a Durable Terminal must map one to the other or use the
//! helper's.

/// The protocol version this helper speaks. A `HELLO` for any other version
/// is refused.
pub const VERSION: u16 = 1;

/// The largest payload a frame may carry.
pub const MAX_PAYLOAD: usize = 64 * 1024;

/// The most output bytes one `OUTPUT` frame carries (its payload starts with
/// the 8-byte offset).
pub const MAX_OUTPUT_CHUNK: usize = MAX_PAYLOAD - 8;

const HEADER: usize = 5;

/// A Terminal size in character cells.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Take over the Terminal: replay from `from`, then live output.
    Attach,
    /// Answer `WELCOME` and close, leaving any attached client alone.
    Peek,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hello {
    pub version: u16,
    pub mode: Mode,
    /// The offset after the last byte the app already has.
    pub from: u64,
    pub size: Size,
}

/// Frames the app sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientFrame {
    Hello(Hello),
    /// Bytes for the PTY.
    Input(Vec<u8>),
    Resize(Size),
    /// All output before this offset has been consumed.
    Ack(u64),
    Terminate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Welcome {
    pub version: u16,
    /// Where the replay starts: `from` clamped to `oldest..=next`. Bytes
    /// `from..start` were overwritten.
    pub start: u64,
    /// The oldest offset still in the ring buffer.
    pub oldest: u64,
    /// The offset the next output byte will get.
    pub next: u64,
    /// The shell's process id.
    pub pid: u32,
    /// When the shell started, Unix milliseconds.
    pub started_at: u64,
    /// Another client was attached when this one said `HELLO`.
    pub attached_elsewhere: bool,
}

/// Frames the helper sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HelperFrame {
    Welcome(Welcome),
    Output {
        offset: u64,
        bytes: Vec<u8>,
    },
    /// The shell ended: its exit status, or 128 + the signal number.
    Exit(i32),
    /// Another client attached; this one is closed next.
    TakenOver,
    /// Why the helper closes this connection.
    Error(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    TooLong,
    UnknownKind(u8),
    /// A payload of the wrong size or content for its kind.
    BadPayload(u8),
    UnsupportedVersion(u16),
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLong => write!(f, "frame longer than {MAX_PAYLOAD} bytes"),
            Self::UnknownKind(kind) => write!(f, "unknown frame kind {kind}"),
            Self::BadPayload(kind) => write!(f, "malformed frame of kind {kind}"),
            Self::UnsupportedVersion(version) => write!(
                f,
                "protocol version {version} is not supported; this helper speaks version {VERSION}"
            ),
        }
    }
}

fn frame(out: &mut Vec<u8>, kind: u8, payload_len: usize, payload: impl FnOnce(&mut Vec<u8>)) {
    debug_assert!(payload_len <= MAX_PAYLOAD);
    out.push(kind);
    out.extend_from_slice(&(payload_len as u32).to_le_bytes());
    let before = out.len();
    payload(out);
    debug_assert_eq!(out.len() - before, payload_len);
}

impl ClientFrame {
    pub fn encode(&self, out: &mut Vec<u8>) {
        match self {
            Self::Hello(hello) => frame(out, 1, 15, |out| {
                out.extend_from_slice(&hello.version.to_le_bytes());
                out.push(match hello.mode {
                    Mode::Attach => 0,
                    Mode::Peek => 1,
                });
                out.extend_from_slice(&hello.from.to_le_bytes());
                put_size(out, hello.size);
            }),
            // Input over MAX_PAYLOAD goes as several frames.
            Self::Input(bytes) if bytes.is_empty() => frame(out, 2, 0, |_| {}),
            Self::Input(bytes) => {
                for chunk in bytes.chunks(MAX_PAYLOAD) {
                    frame(out, 2, chunk.len(), |out| out.extend_from_slice(chunk));
                }
            }
            Self::Resize(size) => frame(out, 3, 4, |out| put_size(out, *size)),
            Self::Ack(offset) => frame(out, 4, 8, |out| {
                out.extend_from_slice(&offset.to_le_bytes())
            }),
            Self::Terminate => frame(out, 5, 0, |_| {}),
        }
    }

    fn decode(kind: u8, payload: &[u8]) -> Result<Self, FrameError> {
        let mut r = Reader {
            bytes: payload,
            kind,
        };
        let frame = match kind {
            1 => {
                let version = r.u16()?;
                if version != VERSION {
                    return Err(FrameError::UnsupportedVersion(version));
                }
                let mode = match r.u8()? {
                    0 => Mode::Attach,
                    1 => Mode::Peek,
                    _ => return Err(FrameError::BadPayload(kind)),
                };
                Self::Hello(Hello {
                    version,
                    mode,
                    from: r.u64()?,
                    size: r.size()?,
                })
            }
            2 => return Ok(Self::Input(payload.to_vec())),
            3 => Self::Resize(r.size()?),
            4 => Self::Ack(r.u64()?),
            5 => Self::Terminate,
            _ => return Err(FrameError::UnknownKind(kind)),
        };
        r.end()?;
        Ok(frame)
    }
}

impl HelperFrame {
    pub fn encode(&self, out: &mut Vec<u8>) {
        match self {
            Self::Welcome(w) => frame(out, 1, 39, |out| {
                out.extend_from_slice(&w.version.to_le_bytes());
                out.extend_from_slice(&w.start.to_le_bytes());
                out.extend_from_slice(&w.oldest.to_le_bytes());
                out.extend_from_slice(&w.next.to_le_bytes());
                out.extend_from_slice(&w.pid.to_le_bytes());
                out.extend_from_slice(&w.started_at.to_le_bytes());
                out.push(w.attached_elsewhere as u8);
            }),
            Self::Output { offset, bytes } => frame(out, 2, 8 + bytes.len(), |out| {
                out.extend_from_slice(&offset.to_le_bytes());
                out.extend_from_slice(bytes);
            }),
            Self::Exit(code) => frame(out, 3, 4, |out| out.extend_from_slice(&code.to_le_bytes())),
            Self::TakenOver => frame(out, 4, 0, |_| {}),
            Self::Error(reason) => {
                let reason = truncate_utf8(reason, MAX_PAYLOAD);
                frame(out, 5, reason.len(), |out| {
                    out.extend_from_slice(reason.as_bytes())
                })
            }
        }
    }

    fn decode(kind: u8, payload: &[u8]) -> Result<Self, FrameError> {
        let mut r = Reader {
            bytes: payload,
            kind,
        };
        let frame = match kind {
            1 => Self::Welcome(Welcome {
                version: r.u16()?,
                start: r.u64()?,
                oldest: r.u64()?,
                next: r.u64()?,
                pid: r.u32()?,
                started_at: r.u64()?,
                attached_elsewhere: r.u8()? != 0,
            }),
            2 => {
                let offset = r.u64()?;
                return Ok(Self::Output {
                    offset,
                    bytes: r.bytes.to_vec(),
                });
            }
            3 => Self::Exit(r.u32()? as i32),
            4 => Self::TakenOver,
            5 => {
                return String::from_utf8(payload.to_vec())
                    .map(Self::Error)
                    .map_err(|_| FrameError::BadPayload(kind))
            }
            _ => return Err(FrameError::UnknownKind(kind)),
        };
        r.end()?;
        Ok(frame)
    }
}

fn put_size(out: &mut Vec<u8>, size: Size) {
    out.extend_from_slice(&size.cols.to_le_bytes());
    out.extend_from_slice(&size.rows.to_le_bytes());
}

fn truncate_utf8(text: &str, max: usize) -> &str {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

struct Reader<'a> {
    bytes: &'a [u8],
    kind: u8,
}

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N], FrameError> {
        let (head, rest) = self
            .bytes
            .split_first_chunk::<N>()
            .ok_or(FrameError::BadPayload(self.kind))?;
        self.bytes = rest;
        Ok(*head)
    }
    fn u8(&mut self) -> Result<u8, FrameError> {
        Ok(self.take::<1>()?[0])
    }
    fn u16(&mut self) -> Result<u16, FrameError> {
        self.take().map(u16::from_le_bytes)
    }
    fn u32(&mut self) -> Result<u32, FrameError> {
        self.take().map(u32::from_le_bytes)
    }
    fn u64(&mut self) -> Result<u64, FrameError> {
        self.take().map(u64::from_le_bytes)
    }
    fn size(&mut self) -> Result<Size, FrameError> {
        Ok(Size {
            cols: self.u16()?,
            rows: self.u16()?,
        })
    }
    fn end(&self) -> Result<(), FrameError> {
        if self.bytes.is_empty() {
            Ok(())
        } else {
            Err(FrameError::BadPayload(self.kind))
        }
    }
}

/// Collects bytes from a stream and hands out whole frames. After an error
/// the stream is out of step and must be closed.
#[derive(Default)]
pub struct Decoder {
    buf: Vec<u8>,
    head: usize,
}

impl Decoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, bytes: &[u8]) {
        if self.head == self.buf.len() {
            self.buf.clear();
            self.head = 0;
        } else if self.head >= 4096 && self.head * 2 >= self.buf.len() {
            let remaining = self.buf.len() - self.head;
            self.buf.copy_within(self.head.., 0);
            self.buf.truncate(remaining);
            self.head = 0;
        }
        self.buf.extend_from_slice(bytes);
    }

    /// The next whole frame from the app, if one has arrived.
    pub fn next_client(&mut self) -> Result<Option<ClientFrame>, FrameError> {
        self.next(ClientFrame::decode)
    }

    /// The next whole frame from the helper, if one has arrived.
    pub fn next_helper(&mut self) -> Result<Option<HelperFrame>, FrameError> {
        self.next(HelperFrame::decode)
    }

    fn next<T>(
        &mut self,
        decode: fn(u8, &[u8]) -> Result<T, FrameError>,
    ) -> Result<Option<T>, FrameError> {
        let avail = &self.buf[self.head..];
        let Some(header) = avail.first_chunk::<HEADER>() else {
            return Ok(None);
        };
        let kind = header[0];
        let len = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
        if len > MAX_PAYLOAD {
            return Err(FrameError::TooLong);
        }
        if avail.len() < HEADER + len {
            return Ok(None);
        }
        let frame = decode(kind, &avail[HEADER..HEADER + len]);
        self.head += HEADER + len;
        if self.head == self.buf.len() {
            self.buf.clear();
            self.head = 0;
        }
        frame.map(Some)
    }
}
