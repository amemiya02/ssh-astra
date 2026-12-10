//! The last stretch of a Terminal's output, numbered by byte offset.
//!
//! Every output byte a Terminal sends to its screen gets the next offset, a
//! `u64` that starts at 0 when the Terminal opens and keeps counting across
//! reconnects. The buffer keeps the most recent [`OutputBuffer::CAPACITY`]
//! bytes. A screen that has shown everything before offset X asks for the
//! bytes from X on ([`OutputBuffer::since`]); bytes already dropped are
//! reported as missing rather than skipped silently.

use crate::util::MutexExt;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};

use super::{Result, TerminalError};

/// Shared between whoever records a Terminal's output and whoever replays it.
/// Cloning shares the same buffer.
#[derive(Clone)]
pub struct OutputBuffer(Arc<Mutex<Ring>>);

struct Ring {
    capacity: usize,
    bytes: VecDeque<u8>,
    /// The offset after the newest byte.
    end: u64,
}

/// Output from a requested offset to the end of what the Terminal has sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputSince {
    /// Bytes from the requested offset on that were dropped before the
    /// request: `bytes` starts this far after it.
    pub missing: u64,
    pub bytes: Vec<u8>,
    /// The offset after `bytes`.
    pub end: u64,
}

impl OutputBuffer {
    /// Holds well over what can arrive while a tab moves to another Window: a
    /// paused Terminal stops at `OutputFlow::HIGH_WATER` unacknowledged bytes.
    /// Memory grows with output up to this, per Terminal.
    pub const CAPACITY: usize = 1024 * 1024;

    pub fn new() -> Self {
        Self::with_capacity(Self::CAPACITY)
    }

    /// A buffer that keeps the last `capacity` bytes.
    pub fn with_capacity(capacity: usize) -> Self {
        Self(Arc::new(Mutex::new(Ring {
            capacity,
            bytes: VecDeque::new(),
            end: 0,
        })))
    }

    /// Records the next output bytes.
    pub fn push(&self, bytes: &[u8]) {
        let mut ring = self.lock();
        ring.end += bytes.len() as u64;
        let keep = &bytes[bytes.len().saturating_sub(ring.capacity)..];
        let overflow = (ring.bytes.len() + keep.len()).saturating_sub(ring.capacity);
        ring.bytes.drain(..overflow);
        // Grow by doubling, but never allocate past the capacity.
        let needed = ring.bytes.len() + keep.len();
        if needed > ring.bytes.capacity() {
            let target = needed.max(ring.bytes.capacity() * 2).min(ring.capacity);
            let additional = target - ring.bytes.len();
            ring.bytes.reserve_exact(additional);
        }
        ring.bytes.extend(keep);
    }

    /// The offset after the newest byte.
    pub fn end(&self) -> u64 {
        self.lock().end
    }

    /// Everything from `from` to the end.
    pub fn since(&self, from: u64) -> Result<OutputSince> {
        let end = self.end();
        self.between(from, end)
    }

    /// The bytes from `from` up to `to`, which may not be past the end.
    pub fn between(&self, from: u64, to: u64) -> Result<OutputSince> {
        let ring = self.lock();
        if to > ring.end || from > to {
            return Err(TerminalError::OffsetAhead {
                offset: from.max(to),
                end: ring.end.min(to),
            });
        }
        let oldest = ring.end - ring.bytes.len() as u64;
        let start = from.clamp(oldest.min(to), to);
        let bytes = if start < oldest {
            Vec::new()
        } else {
            let lo = (start - oldest) as usize;
            let hi = (to - oldest) as usize;
            let mut out = Vec::with_capacity(hi - lo);
            let (first, second) = ring.bytes.as_slices();
            if lo < first.len() {
                out.extend_from_slice(&first[lo..hi.min(first.len())]);
            }
            if hi > first.len() {
                out.extend_from_slice(&second[lo.saturating_sub(first.len())..hi - first.len()]);
            }
            out
        };
        Ok(OutputSince {
            missing: start - from,
            bytes,
            end: to,
        })
    }

    fn lock(&self) -> MutexGuard<'_, Ring> {
        self.0.lock_or_recover()
    }
}

/// The same buffer, not equal contents.
impl PartialEq for OutputBuffer {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for OutputBuffer {}

impl std::fmt::Debug for OutputBuffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "OutputBuffer(end {})", self.end())
    }
}

impl Default for OutputBuffer {
    fn default() -> Self {
        Self::new()
    }
}
