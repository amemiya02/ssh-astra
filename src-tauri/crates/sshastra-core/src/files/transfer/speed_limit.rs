//! The queue's speed limit: one budget of bytes per second that every
//! running transfer draws from ([`TransferSettings::speed_limit`](super::TransferSettings::speed_limit)).
//!
//! Each step of a copy reads at most [`SpeedLimit::step`] bytes, then
//! reserves what it read and waits until the limit has paid for it before
//! writing it on, so `n` bytes never take less than
//! `n / limit` seconds, however many copies share it. Reservations are
//! served in the order they were made. Changing the limit wakes every
//! waiting step, which reserves again at the new rate.

use std::sync::Mutex;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::Instant;

/// The smallest step a limited copy moves at once.
const MIN_STEP: usize = 4 * 1024;

pub(super) struct SpeedLimit {
    state: Mutex<Budget>,
    /// Counts changes of the limit, so waiting steps start again.
    changed: watch::Sender<u64>,
}

struct Budget {
    /// Bytes per second; 0 is no limit.
    rate: u64,
    /// When every reservation made so far is paid for.
    paid_until: Instant,
}

impl SpeedLimit {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(Budget {
                rate: 0,
                paid_until: Instant::now(),
            }),
            changed: watch::Sender::new(0),
        }
    }

    /// Sets the limit in bytes per second (0: none). Steps already waiting
    /// reserve again at the new rate.
    pub(super) fn set(&self, rate: u64) {
        {
            let mut budget = self.lock();
            if budget.rate == rate {
                return;
            }
            budget.rate = rate;
            budget.paid_until = Instant::now();
        }
        self.changed.send_modify(|count| *count += 1);
    }

    /// How many of `want` bytes the next step should move: a quarter of a
    /// second's worth at most, so progress and a changed limit show soon.
    pub(super) fn step(&self, want: usize) -> usize {
        match self.lock().rate {
            0 => want,
            rate => want.min(((rate / 4) as usize).max(MIN_STEP)),
        }
    }

    /// Whether a limit is set.
    pub(super) fn limited(&self) -> bool {
        self.lock().rate > 0
    }

    /// Waits until `bytes` may move.
    pub(super) async fn acquire(&self, bytes: usize) {
        let mut changes = self.changed.subscribe();
        loop {
            changes.borrow_and_update();
            let due = {
                let mut budget = self.lock();
                if budget.rate == 0 {
                    return;
                }
                let cost = Duration::from_secs_f64(bytes as f64 / budget.rate as f64);
                let start = budget.paid_until.max(Instant::now());
                budget.paid_until = start + cost;
                budget.paid_until
            };
            tokio::select! {
                () = tokio::time::sleep_until(due) => return,
                changed = changes.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Budget> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}
