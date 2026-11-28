//! Where a saved screen leaves off in a Durable Terminal's raw output
//! (ADR 0004, "matching offsets").
//!
//! A saved screen is the screen up to a screen offset X (`OutputBuffer`
//! numbering). A restarted app shows it and attaches to the Durable Terminal
//! from the helper's raw offset that produced exactly the screen bytes up to
//! X, so nothing is shown twice or lost. The Terminal records, after each
//! shell event it takes, the pair (screen end, raw end); runs of pairs with
//! the same difference are kept as one entry, which is all of them for UTF-8
//! output once the Shell integration startup is over.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::DurableId;
use crate::terminal::OutputBuffer;

/// How a restarted app attaches to a Durable Terminal after showing its
/// saved screen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableResume {
    pub id: DurableId,
    /// The helper's raw offset right after the saved screen.
    pub from: u64,
    /// Shell integration was on in the shell at that point: its markers are
    /// read from the first replayed byte.
    pub integrated: bool,
}

/// Screen offsets to raw offsets for one Durable Terminal. Cloning shares
/// the table.
#[derive(Clone)]
pub struct OffsetTable(Arc<Mutex<Table>>);

struct Table {
    screen: OutputBuffer,
    runs: VecDeque<Run>,
}

/// Every recorded screen offset from `start` to `end` maps to its raw
/// offset by the same difference.
#[derive(Debug, Clone, Copy)]
struct Run {
    start: u64,
    end: u64,
    /// raw - screen.
    delta: i128,
    integrated: bool,
}

impl OffsetTable {
    /// Runs kept at most; older ones go first. Far more than a screen can
    /// fall behind (`OutputFlow::HIGH_WATER`).
    const MAX_RUNS: usize = 4096;

    /// A table for a Terminal whose screen output `screen` records.
    pub fn new(screen: OutputBuffer) -> Self {
        Self(Arc::new(Mutex::new(Table {
            screen,
            runs: VecDeque::new(),
        })))
    }

    /// Everything shown so far came from the raw output before `raw`.
    pub fn record(&self, raw: u64, integrated: bool) {
        let mut table = self.lock();
        let screen = table.screen.end();
        let delta = i128::from(raw) - i128::from(screen);
        if let Some(last) = table.runs.back_mut() {
            if last.delta == delta && last.integrated == integrated && screen >= last.end {
                last.end = screen;
                return;
            }
        }
        table.runs.push_back(Run {
            start: screen,
            end: screen,
            delta,
            integrated,
        });
        let oldest = screen.saturating_sub(OutputBuffer::CAPACITY as u64);
        while table.runs.len() > Self::MAX_RUNS
            || table.runs.front().is_some_and(|run| run.end < oldest)
        {
            table.runs.pop_front();
        }
    }

    /// The raw offset after the raw bytes that made the screen bytes up to
    /// `screen`, and whether Shell integration was on there. The earliest
    /// such point when several raw offsets made the same screen (bytes
    /// that showed nothing yet are replayed rather than lost). `None` when
    /// no such point was recorded.
    pub fn raw_at(&self, screen: u64) -> Option<(u64, bool)> {
        let table = self.lock();
        let run = table
            .runs
            .iter()
            .find(|run| run.start <= screen && screen <= run.end)?;
        let raw = u64::try_from(i128::from(screen) + run.delta).ok()?;
        Some((raw, run.integrated))
    }

    fn lock(&self) -> MutexGuard<'_, Table> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::OffsetTable;
    use crate::terminal::OutputBuffer;

    #[test]
    fn screen_offsets_map_to_the_raw_offsets_that_made_them() {
        let screen = OutputBuffer::new();
        let table = OffsetTable::new(screen.clone());
        // Hidden startup: 40 raw bytes, nothing shown, not integrated yet.
        table.record(40, false);
        // The ready marker turns integration on, then output shows 1:1.
        screen.push(b"\r\x1b[K$ ");
        table.record(44, true);
        screen.push(b"ls\r\n");
        table.record(48, true);
        screen.push(b"a b\r\n");
        table.record(53, true);

        assert_eq!(table.raw_at(0), Some((40, false)));
        assert_eq!(table.raw_at(6), Some((44, true)));
        assert_eq!(table.raw_at(10), Some((48, true)));
        assert_eq!(table.raw_at(15), Some((53, true)));
        assert_eq!(table.raw_at(16), None, "not shown yet");
    }

    #[test]
    fn the_earliest_raw_offset_wins_for_bytes_that_showed_nothing() {
        let screen = OutputBuffer::new();
        let table = OffsetTable::new(screen.clone());
        screen.push(b"ab");
        table.record(2, true);
        // Half a character: taken from the shell, not shown yet.
        table.record(3, true);
        assert_eq!(table.raw_at(2), Some((2, true)));
    }

    #[test]
    fn steady_output_keeps_one_entry() {
        let screen = OutputBuffer::new();
        let table = OffsetTable::new(screen.clone());
        for i in 1..=10_000u64 {
            screen.push(b"x");
            table.record(i + 5, true);
        }
        assert_eq!(table.lock().runs.len(), 1);
        assert_eq!(table.raw_at(1234), Some((1239, true)));
    }
}
