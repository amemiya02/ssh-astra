//! The queue's speed limit: one budget of bytes per second that every
//! running transfer draws from ([`TransferSettings::speed_limit`](super::TransferSettings::speed_limit)).
//!
//! Each step of a copy reads at most [`SpeedLimit::step`] bytes, then
//! reserves what it read and waits until the limit has paid for it before
//! writing it on, so `n` bytes never take less than
//! `n / limit` seconds, however many copies share it. Reservations are
//! served in the order they were made. Changing the limit wakes every
//! waiting step, which reserves again at the new rate.

use crate::util::MutexExt;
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
    /// Monotonic generation bumped each time `set` resets `paid_until`.
    generation: u64,
    /// When every reservation made so far is paid for.
    paid_until: Instant,
}

struct RefundGuard<'a> {
    limit: &'a SpeedLimit,
    generation: u64,
    cost: Duration,
    due: Instant,
    armed: bool,
}

impl Drop for RefundGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let now = Instant::now();
        let unused = self.due.saturating_duration_since(now).min(self.cost);
        if unused.is_zero() {
            return;
        }
        let mut budget = self.limit.lock();
        if budget.generation == self.generation {
            budget.paid_until = budget
                .paid_until
                .checked_sub(unused)
                .unwrap_or(now)
                .max(now);
        }
    }
}

impl SpeedLimit {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(Budget {
                rate: 0,
                generation: 0,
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
            budget.generation = budget.generation.wrapping_add(1);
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

    /// Waits until `bytes` may move. Cancelling while waiting refunds the
    /// unspent portion of the reservation so other transfers do not stall.
    pub(super) async fn acquire(&self, bytes: usize) {
        let mut changes = self.changed.subscribe();
        loop {
            changes.borrow_and_update();
            let (due, cost, generation) = {
                let mut budget = self.lock();
                if budget.rate == 0 {
                    return;
                }
                let cost = Duration::from_secs_f64(bytes as f64 / budget.rate as f64);
                let start = budget.paid_until.max(Instant::now());
                budget.paid_until = start + cost;
                (budget.paid_until, cost, budget.generation)
            };
            let mut guard = RefundGuard {
                limit: self,
                generation,
                cost,
                due,
                armed: true,
            };
            tokio::select! {
                () = tokio::time::sleep_until(due) => {
                    guard.armed = false;
                    return;
                }
                changed = changes.changed() => {
                    guard.armed = false;
                    if changed.is_err() {
                        return;
                    }
                }
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Budget> {
        self.state.lock_or_recover()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a5_5_cancelled_acquire_refunds_budget_for_next_transfer() {
        let limit = SpeedLimit::new();
        limit.set(10_000); // 10 KB/s

        // Reserve 1 MiB (~104 s), then cancel immediately
        let fut = limit.acquire(1_048_576);
        let _ = tokio::time::timeout(Duration::from_millis(5), fut).await;

        // Next small transfer (100 bytes = 10ms) must NOT wait 104 seconds!
        let start = Instant::now();
        limit.acquire(100).await;
        assert!(
            start.elapsed() < Duration::from_secs(1),
            "next transfer stalled for cancelled reservation: {:?}",
            start.elapsed()
        );
    }
}
