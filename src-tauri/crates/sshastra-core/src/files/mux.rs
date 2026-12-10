//! Several SFTP sessions over one SFTP server stream (ADR 0005): an elevated
//! session runs exactly one `sftp-server` under `sudo`, and everything that
//! would open another SFTP channel gets a virtual stream of it instead.

use crate::util::MutexExt;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream};
use tokio::sync::mpsc;

use super::{FsError, FsResult};

const INIT: u8 = 1;
const VERSION: u8 = 2;
/// Longer than any packet an SFTP server sends or accepts (OpenSSH's limit
/// is 256 KiB); anything longer ends the stream.
const MAX_PACKET: usize = 1024 * 1024;
/// What a virtual stream buffers in each direction.
const STREAM_BUFFER: usize = 256 * 1024;

/// One SFTP server stream shared by any number of SFTP sessions. Every
/// packet but `INIT` / `VERSION` carries a request id: the mux gives each
/// request an id of its own and sends the reply back to the session that
/// asked, under the session's id. The server's `VERSION` (its answer to the
/// one `INIT` sent before the mux took over) answers each session's `INIT`.
///
/// Dropping a session drops the replies still owed to it. The server stream
/// is shut down once the mux and every session it handed out are gone.
pub struct SftpMux {
    shared: Arc<Shared>,
}

struct Shared {
    to_server: mpsc::UnboundedSender<Vec<u8>>,
    /// The whole `VERSION` packet, length included.
    version: Vec<u8>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    closed: bool,
    next_stream: u64,
    next_id: u32,
    streams: HashMap<u64, mpsc::UnboundedSender<Vec<u8>>>,
    /// The mux's request id → the session and its own id.
    pending: HashMap<u32, (u64, u32)>,
}

impl SftpMux {
    /// Takes over `server`, an SFTP server that already answered `INIT`
    /// with `version` (the whole packet, length included).
    pub fn new<S>(server: S, version: Vec<u8>) -> Self
    where
        S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        let (reader, mut writer) = tokio::io::split(server);
        let (to_server, mut outgoing) = mpsc::unbounded_channel::<Vec<u8>>();
        let shared = Arc::new(Shared {
            to_server,
            version,
            state: Mutex::new(State::default()),
        });
        tokio::spawn(async move {
            while let Some(packet) = outgoing.recv().await {
                if writer.write_all(&packet).await.is_err() {
                    break;
                }
            }
            // Every sender is gone: end of file tells the server to exit.
            let _ = writer.shutdown().await;
        });
        tokio::spawn(route_replies(reader, Arc::downgrade(&shared)));
        Self { shared }
    }

    /// A new SFTP session's stream. [`FsError::NotConnected`] once the
    /// server has gone away.
    pub fn open_stream(&self) -> FsResult<DuplexStream> {
        let (session, ours) = tokio::io::duplex(STREAM_BUFFER);
        let (replies, mut queued) = mpsc::unbounded_channel::<Vec<u8>>();
        let stream = {
            let mut state = self.shared.lock();
            if state.closed {
                return Err(FsError::NotConnected);
            }
            let stream = state.next_stream;
            state.next_stream += 1;
            state.streams.insert(stream, replies);
            stream
        };
        let (mut reader, mut writer) = tokio::io::split(ours);
        tokio::spawn(async move {
            while let Some(packet) = queued.recv().await {
                if writer.write_all(&packet).await.is_err() {
                    break;
                }
            }
            let _ = writer.shutdown().await;
        });
        let shared = Arc::clone(&self.shared);
        tokio::spawn(async move {
            while let Ok(Some(packet)) = read_packet(&mut reader).await {
                shared.request(stream, packet);
            }
            shared.forget(stream);
        });
        Ok(session)
    }
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock_or_recover()
    }

    /// Sends a session's packet on to the server under an id of the mux's.
    fn request(&self, stream: u64, mut packet: Vec<u8>) {
        let mut state = self.lock();
        if packet[4] == INIT {
            if let Some(replies) = state.streams.get(&stream) {
                let _ = replies.send(self.version.clone());
            }
            return;
        }
        if state.closed || packet.len() < 9 {
            return;
        }
        let theirs = u32::from_be_bytes(packet[5..9].try_into().expect("four bytes"));
        let mut ours = state.next_id;
        while state.pending.contains_key(&ours) {
            ours = ours.wrapping_add(1);
        }
        state.next_id = ours.wrapping_add(1);
        state.pending.insert(ours, (stream, theirs));
        packet[5..9].copy_from_slice(&ours.to_be_bytes());
        let _ = self.to_server.send(packet);
    }

    fn forget(&self, stream: u64) {
        let mut state = self.lock();
        state.streams.remove(&stream);
        state.pending.retain(|_, (owner, _)| *owner != stream);
    }
}

/// Hands each of the server's replies to the session that asked; replies
/// owed to a session that is gone are dropped. Holds the mux only weakly,
/// so it never keeps the server open by itself.
async fn route_replies<R: AsyncRead + Unpin>(mut server: R, shared: Weak<Shared>) {
    while let Ok(Some(mut packet)) = read_packet(&mut server).await {
        let Some(shared) = shared.upgrade() else {
            return;
        };
        if packet.len() < 9 || matches!(packet[4], INIT | VERSION) {
            continue;
        }
        let ours = u32::from_be_bytes(packet[5..9].try_into().expect("four bytes"));
        let mut state = shared.lock();
        let Some((stream, theirs)) = state.pending.remove(&ours) else {
            continue;
        };
        packet[5..9].copy_from_slice(&theirs.to_be_bytes());
        if let Some(replies) = state.streams.get(&stream) {
            let _ = replies.send(packet);
        }
    }
    if let Some(shared) = shared.upgrade() {
        let mut state = shared.lock();
        state.closed = true;
        // Ends each session's reply stream, so its client sees the end.
        state.streams.clear();
        state.pending.clear();
    }
}

/// One whole packet, length included; `None` at end of file.
async fn read_packet<R: AsyncRead + Unpin>(from: &mut R) -> std::io::Result<Option<Vec<u8>>> {
    let mut length = [0; 4];
    match from.read_exact(&mut length).await {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let body = u32::from_be_bytes(length) as usize;
    if body == 0 || body > MAX_PACKET {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "SFTP packet length out of range",
        ));
    }
    let mut packet = vec![0; 4 + body];
    packet[..4].copy_from_slice(&length);
    from.read_exact(&mut packet[4..]).await?;
    Ok(Some(packet))
}
