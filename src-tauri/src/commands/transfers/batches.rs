use std::collections::HashMap;
use std::sync::Mutex;

use sshastra_core::files::{Transfer, TransferId, TransferState};

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Summary {
    pub(super) completed: usize,
    pub(super) failed: usize,
    pub(super) cancelled: usize,
    /// Bytes the batch's transfers had done when they finished.
    pub(super) bytes: u64,
}

impl Summary {
    /// Whether the finished batch earns a notification: one with a failure
    /// always does, any other once it moved at least `threshold` bytes.
    pub(super) fn worth_notifying(&self, threshold: u64) -> bool {
        self.failed > 0 || self.bytes >= threshold
    }
}

/// The smallest batch, in bytes, that notifies when it finishes: the
/// `notifications` section's `transfersThresholdMiB` (0, every batch, when unset).
pub(super) fn threshold(notifications: &serde_json::Value) -> u64 {
    notifications["transfersThresholdMiB"]
        .as_u64()
        .map_or(0, |mib| mib.saturating_mul(1024 * 1024))
}

struct Batch {
    remaining: usize,
    summary: Summary,
}

#[derive(Clone, Copy)]
enum Outcome {
    Completed,
    Failed,
    Cancelled,
}

#[derive(Default)]
struct Pending {
    enqueuing: usize,
    next_batch: usize,
    batches: HashMap<usize, Batch>,
    batch_by_transfer: HashMap<TransferId, usize>,
    finished_during_enqueue: HashMap<TransferId, (Outcome, u64)>,
}

impl Pending {
    fn finish(&mut self, id: TransferId, outcome: Outcome, bytes: u64) -> Option<Summary> {
        let Some(batch_id) = self.batch_by_transfer.remove(&id) else {
            if self.enqueuing > 0 {
                self.finished_during_enqueue
                    .entry(id)
                    .or_insert((outcome, bytes));
            }
            return None;
        };
        let batch = self.batches.get_mut(&batch_id).expect("tracked batch");
        batch.summary.bytes = batch.summary.bytes.saturating_add(bytes);
        match outcome {
            Outcome::Completed => batch.summary.completed += 1,
            Outcome::Failed => batch.summary.failed += 1,
            Outcome::Cancelled => batch.summary.cancelled += 1,
        }
        batch.remaining -= 1;
        if batch.remaining == 0 {
            self.batches.remove(&batch_id).map(|batch| batch.summary)
        } else {
            None
        }
    }
}

/// Tracks each enqueue request in the app process so the initiating Window can close.
#[derive(Default)]
pub(super) struct TransferBatches(Mutex<Pending>);

impl TransferBatches {
    pub(super) fn track(
        &self,
        enqueue: impl FnOnce() -> Vec<TransferId>,
    ) -> (Vec<TransferId>, Option<Summary>) {
        self.0.lock().unwrap().enqueuing += 1;
        // Queue listeners may run synchronously while enqueueing.
        let ids = enqueue();
        let mut pending = self.0.lock().unwrap();
        let mut summary = None;
        if !ids.is_empty() {
            pending.next_batch += 1;
            let batch = pending.next_batch;
            pending.batches.insert(
                batch,
                Batch {
                    remaining: ids.len(),
                    summary: Summary::default(),
                },
            );
            for id in &ids {
                pending.batch_by_transfer.insert(*id, batch);
                if let Some((outcome, bytes)) = pending.finished_during_enqueue.remove(id) {
                    summary = pending.finish(*id, outcome, bytes).or(summary);
                }
            }
        }
        pending.enqueuing -= 1;
        if pending.enqueuing == 0 {
            pending.finished_during_enqueue.clear();
        }
        (ids, summary)
    }

    pub(super) fn changed(&self, transfer: &Transfer) -> Option<Summary> {
        let outcome = match transfer.state {
            TransferState::Done => Outcome::Completed,
            TransferState::Failed { .. } => Outcome::Failed,
            TransferState::Cancelled => Outcome::Cancelled,
            _ => return None,
        };
        self.0
            .lock()
            .unwrap()
            .finish(transfer.id, outcome, transfer.bytes_done)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sshastra_core::files::TransferDirection;

    fn id(n: u64) -> TransferId {
        serde_json::from_value(n.into()).unwrap()
    }

    #[test]
    fn a_batch_notifies_once_it_moved_the_threshold_or_any_failed() {
        let mib = 1024 * 1024;
        let done = |bytes| Summary {
            completed: 2,
            bytes,
            ..Summary::default()
        };
        assert!(done(0).worth_notifying(0));
        assert!(!done(mib - 1).worth_notifying(mib));
        assert!(done(mib).worth_notifying(mib));
        let cancelled = Summary {
            cancelled: 1,
            bytes: 10,
            ..Summary::default()
        };
        assert!(!cancelled.worth_notifying(mib));
        let failed = Summary {
            failed: 1,
            ..done(10)
        };
        assert!(failed.worth_notifying(mib));
    }

    #[test]
    fn the_threshold_is_the_notifications_sections_mib() {
        let mib = 1024 * 1024;
        assert_eq!(threshold(&serde_json::json!({})), 0);
        assert_eq!(
            threshold(&serde_json::json!({"transfersThresholdMiB": 5})),
            5 * mib
        );
        assert_eq!(
            threshold(&serde_json::json!({"transfersThresholdMiB": -1})),
            0
        );
        assert_eq!(
            threshold(&serde_json::json!({"transfersThresholdMiB": "5"})),
            0
        );
        assert_eq!(
            threshold(&serde_json::json!({"transfersThresholdMiB": u64::MAX})),
            u64::MAX
        );
    }

    fn transfer(n: u64, state: TransferState, bytes_done: u64) -> Transfer {
        Transfer {
            id: id(n),
            direction: TransferDirection::Upload,
            name: "file".into(),
            source: "/local/file".into(),
            target: "/remote/file".into(),
            source_host: None,
            target_host: None,
            state,
            queue_order: None,
            private_source: false,
            unprotected: false,
            bytes_done,
            bytes_total: bytes_done,
            files_done: 0,
            files_total: 1,
            excluded: 0,
        }
    }

    #[test]
    fn counts_early_results_and_finishes_each_app_batch_once() {
        let batches = TransferBatches::default();
        let (_, summary) = batches.track(|| {
            assert_eq!(batches.changed(&transfer(1, TransferState::Done, 7)), None);
            assert_eq!(
                batches.changed(&transfer(1, TransferState::Cancelled, 0)),
                None
            );
            vec![id(1), id(2)]
        });
        assert_eq!(summary, None);

        let (_, summary) = batches.track(|| {
            assert_eq!(
                batches.changed(&transfer(3, TransferState::Cancelled, 2)),
                None
            );
            vec![id(3)]
        });
        assert_eq!(
            summary,
            Some(Summary {
                cancelled: 1,
                bytes: 2,
                ..Summary::default()
            })
        );

        assert_eq!(
            batches.changed(&transfer(2, TransferState::Running, 1)),
            None
        );
        let failed = || TransferState::Failed {
            message: "lost connection".into(),
        };
        assert_eq!(
            batches.changed(&transfer(2, failed(), 3)),
            Some(Summary {
                completed: 1,
                failed: 1,
                cancelled: 0,
                bytes: 10,
            }),
        );
        assert_eq!(batches.changed(&transfer(2, failed(), 3)), None);
    }
}
