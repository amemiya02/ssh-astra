use std::time::{SystemTime, UNIX_EPOCH};

/// When a Terminal's output arrives, for the time column: the app sends a
/// stamp (epoch milliseconds) before an output chunk, and the screen gives the
/// rows that chunk and the ones after it start the stamp's time. The first
/// chunk is stamped, then a chunk only once the last stamp is
/// [`INTERVAL_MS`](Self::INTERVAL_MS) old, so a row's time is never more than
/// that early however the output is cut into chunks, and continuous output
/// costs at most a few stamps a second. The output bytes and their offsets
/// are not touched.
#[derive(Debug, Default)]
pub struct OutputClock {
    last: Option<u64>,
}

impl OutputClock {
    pub const INTERVAL_MS: u64 = 100;

    /// The stamp to send before output arriving at `now_ms`, if it needs one.
    /// A clock that went back stamps at once.
    pub fn stamp(&mut self, now_ms: u64) -> Option<u64> {
        let due = self
            .last
            .is_none_or(|last| now_ms < last || now_ms - last >= Self::INTERVAL_MS);
        due.then(|| {
            self.last = Some(now_ms);
            now_ms
        })
    }

    /// The system clock in epoch milliseconds.
    pub fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_millis() as u64)
    }
}
