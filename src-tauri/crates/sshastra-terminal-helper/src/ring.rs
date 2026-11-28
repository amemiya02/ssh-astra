//! The last stretch of the shell's output, numbered by offset (see
//! [`crate::protocol`] for what an offset counts).

use std::collections::VecDeque;

pub struct Ring {
    capacity: usize,
    bytes: VecDeque<u8>,
    /// The offset of `bytes[0]`.
    oldest: u64,
}

impl Ring {
    /// A ring that keeps the last `capacity` bytes (at least one).
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            bytes: VecDeque::new(),
            oldest: 0,
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// The oldest offset still held.
    pub fn oldest(&self) -> u64 {
        self.oldest
    }

    /// The offset the next byte will get.
    pub fn next(&self) -> u64 {
        self.oldest + self.bytes.len() as u64
    }

    /// Records the next output bytes, dropping the oldest ones past capacity.
    pub fn push(&mut self, bytes: &[u8]) {
        let skip = bytes.len().saturating_sub(self.capacity);
        let kept = &bytes[skip..];
        let over = (self.bytes.len() + kept.len()).saturating_sub(self.capacity);
        self.bytes.drain(..over);
        self.oldest += (skip + over) as u64;
        self.bytes.extend(kept);
    }

    /// Appends up to `max` bytes from offset `from` (clamped to what is held)
    /// to `out` and returns how many.
    pub fn copy_from(&self, from: u64, max: usize, out: &mut Vec<u8>) -> usize {
        let start = from.clamp(self.oldest, self.next()) - self.oldest;
        let (a, b) = self.bytes.as_slices();
        let mut copied = 0;
        let mut skip = start as usize;
        for part in [a, b] {
            if skip >= part.len() {
                skip -= part.len();
                continue;
            }
            let take = (part.len() - skip).min(max - copied);
            out.extend_from_slice(&part[skip..skip + take]);
            copied += take;
            skip = 0;
        }
        copied
    }
}
