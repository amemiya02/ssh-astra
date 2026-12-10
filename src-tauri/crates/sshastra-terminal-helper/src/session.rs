//! What the helper does with each client, apart from sockets and the PTY.
//!
//! The process loop feeds in the shell's output, every frame a connection
//! sends and the shell's end, and carries out the [`Effect`]s. Output to the
//! attached client is pulled with [`Session::next_frame`] whenever its socket
//! can take more, which keeps flow control in one place.

use crate::flow::Flow;
use crate::protocol::{
    ClientFrame, FrameError, Hello, HelperFrame, Mode, Size, Welcome, MAX_OUTPUT_CHUNK, VERSION,
};
use crate::ring::Ring;

/// Names one accepted connection for as long as it is open.
pub type ConnId = u64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    /// Queue a frame on a connection.
    Send(ConnId, HelperFrame),
    /// Close a connection once what is queued on it has been written.
    Close(ConnId),
    /// Write bytes to the PTY.
    Input(Vec<u8>),
    Resize(Size),
    /// End the shell.
    Terminate,
}

struct Client {
    conn: ConnId,
    /// The offset after the last byte queued for this client.
    sent: u64,
    acked: u64,
    exit_sent: bool,
}

pub struct Session {
    ring: Ring,
    flow: Flow,
    client: Option<Client>,
    exit: Option<i32>,
    pid: u32,
    started_at: u64,
}

impl Session {
    /// A session for the shell `pid`, started at `started_at` (Unix ms), that
    /// keeps the last `ring_bytes` of output.
    pub fn new(ring_bytes: usize, pid: u32, started_at: u64) -> Self {
        let ring = Ring::new(ring_bytes);
        Self {
            flow: Flow::for_ring(ring.capacity()),
            ring,
            client: None,
            exit: None,
            pid,
            started_at,
        }
    }

    /// The connection attached now, if any.
    pub fn attached(&self) -> Option<ConnId> {
        self.client.as_ref().map(|c| c.conn)
    }

    /// Records bytes read from the PTY.
    pub fn pty_output(&mut self, bytes: &[u8]) {
        self.ring.push(bytes);
    }

    /// How many bytes may be read from the PTY now. Unlimited with no client
    /// attached; otherwise flow control decides.
    pub fn pty_read_limit(&self) -> usize {
        match &self.client {
            None => usize::MAX,
            Some(client) => self.flow.readable(self.ring.next() - client.sent),
        }
    }

    /// The shell ended with `code`.
    pub fn exited(&mut self, code: i32) {
        self.exit.get_or_insert(code);
    }

    /// The shell ended and any attached client has been sent `EXIT`.
    pub fn finished(&self) -> bool {
        self.exit.is_some() && self.client.as_ref().is_none_or(|c| c.exit_sent)
    }

    /// Handles a frame from connection `conn`.
    pub fn received(&mut self, conn: ConnId, frame: ClientFrame, out: &mut Vec<Effect>) {
        if self.attached() != Some(conn) {
            match frame {
                ClientFrame::Hello(hello) => self.hello(conn, hello, out),
                _ => self.close_with(conn, "expected HELLO".into(), out),
            }
            return;
        }
        match frame {
            ClientFrame::Hello(_) => self.close_with(conn, "HELLO sent twice".into(), out),
            ClientFrame::Input(bytes) => out.push(Effect::Input(bytes)),
            ClientFrame::Resize(size) => out.push(Effect::Resize(size)),
            ClientFrame::Ack(offset) => {
                if let Some(client) = &mut self.client {
                    client.acked = client.acked.max(offset.min(client.sent));
                }
            }
            ClientFrame::Terminate => out.push(Effect::Terminate),
        }
    }

    /// Connection `conn` sent bytes that are not a valid frame.
    pub fn refused(&mut self, conn: ConnId, error: FrameError, out: &mut Vec<Effect>) {
        self.close_with(conn, error.to_string(), out);
    }

    /// Connection `conn` closed or failed.
    pub fn disconnected(&mut self, conn: ConnId) {
        if self.attached() == Some(conn) {
            self.client = None;
        }
    }

    /// The next frame for connection `conn` if it is the attached client:
    /// output that flow control allows, then `EXIT` once the shell ended and
    /// all its output went out.
    pub fn next_frame(&mut self, conn: ConnId) -> Option<HelperFrame> {
        let client = self.client.as_mut().filter(|c| c.conn == conn)?;
        // If unthrottled output (e.g. post-exit drain) advanced `ring.oldest()` past `client.sent`,
        // advance `client.sent` and `client.acked` so Output offsets match the real stream position
        // and bytes are never delivered twice.
        let oldest = self.ring.oldest();
        if client.sent < oldest {
            client.sent = oldest;
            client.acked = client.acked.max(oldest);
        }
        let max = self
            .flow
            .sendable(client.sent, client.acked)
            .min(MAX_OUTPUT_CHUNK);
        let mut bytes = Vec::new();
        let n = self.ring.copy_from(client.sent, max, &mut bytes);
        if n > 0 {
            let offset = client.sent;
            client.sent += n as u64;
            return Some(HelperFrame::Output { offset, bytes });
        }
        match self.exit {
            Some(code) if !client.exit_sent && client.sent == self.ring.next() => {
                client.exit_sent = true;
                Some(HelperFrame::Exit(code))
            }
            _ => None,
        }
    }

    fn hello(&mut self, conn: ConnId, hello: Hello, out: &mut Vec<Effect>) {
        let start = hello.from.clamp(self.ring.oldest(), self.ring.next());
        let welcome = HelperFrame::Welcome(Welcome {
            version: VERSION,
            start,
            oldest: self.ring.oldest(),
            next: self.ring.next(),
            pid: self.pid,
            started_at: self.started_at,
            attached_elsewhere: self.client.is_some(),
        });
        match hello.mode {
            Mode::Peek => {
                out.push(Effect::Send(conn, welcome));
                out.push(Effect::Close(conn));
            }
            Mode::Attach => {
                if let Some(previous) = self.client.take() {
                    out.push(Effect::Send(previous.conn, HelperFrame::TakenOver));
                    out.push(Effect::Close(previous.conn));
                }
                out.push(Effect::Send(conn, welcome));
                out.push(Effect::Resize(hello.size));
                self.client = Some(Client {
                    conn,
                    sent: start,
                    acked: start,
                    exit_sent: false,
                });
            }
        }
    }

    fn close_with(&mut self, conn: ConnId, reason: String, out: &mut Vec<Effect>) {
        self.disconnected(conn);
        out.push(Effect::Send(conn, HelperFrame::Error(reason)));
        out.push(Effect::Close(conn));
    }
}
