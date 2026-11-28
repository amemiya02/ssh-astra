//! Flow control while a client is attached (ADR 0004).
//!
//! The helper sends output only while `sent - acked` is under the window, and
//! stops reading the PTY once the unsent bytes reach `ring - window`. Then
//! `next - acked` never exceeds the ring, so an attached client never loses a
//! byte it has not acknowledged, and the program blocks on its next write as
//! on any slow Terminal. With no client attached the helper reads without
//! limit and the ring overwrites its oldest bytes.

/// How far output may run ahead of the client's last `ACK`.
pub const WINDOW: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct Flow {
    window: usize,
    pause_at: usize,
}

impl Flow {
    /// Flow control for a ring of `capacity` bytes. A ring smaller than four
    /// windows (tests use them) gets a quarter of itself as its window.
    pub fn for_ring(capacity: usize) -> Self {
        let window = WINDOW.min(capacity / 4).max(1);
        Self {
            window,
            pause_at: capacity.saturating_sub(window),
        }
    }

    /// How many more bytes may be sent now.
    pub fn sendable(&self, sent: u64, acked: u64) -> usize {
        self.window
            .saturating_sub(sent.saturating_sub(acked) as usize)
    }

    /// How many bytes may be read from the PTY now, given the bytes not yet
    /// sent to the attached client.
    pub fn readable(&self, unsent: u64) -> usize {
        self.pause_at.saturating_sub(unsent as usize)
    }
}
