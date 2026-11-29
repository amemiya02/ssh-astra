//! Sync from a folder comparison ([`super::compare_folders`]): the entries
//! the user checked are copied one way, or each to the side where it is
//! older, as one batch of the [`TransferQueue`].
//!
//! - [`SyncDirection::Upload`] / [`SyncDirection::Download`] copy every
//!   checked entry that differs onto the other side, replacing what is there.
//!   An entry only on the destination is deleted only when deletes are on
//!   (they are off by default), otherwise left alone.
//! - [`SyncDirection::Newer`] copies an entry on one side only to the other,
//!   and a file on both sides from the side whose modification time is
//!   later. When either time is unknown, or the two are equal (sizes
//!   differ), the entry is left alone: nothing tells which one is newer.
//!   Nothing is ever deleted. Its transfers overwrite only an older file
//!   (`OverwriteIfNewer`), so a file changed since the comparison is not
//!   lost.
//! - A file on one side and a folder of the same name on the other
//!   ([`Difference::Kind`]) is never synced: it would take deleting one of
//!   them first.
//! - Entries that are the same, and entries not checked, are not touched.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{
    join, remove_tree, ConflictAction, Difference, FileStat, FolderEntry, FsError, FsResult,
    RemoteFs, RemoteTransfer, TransferId, TransferQueue,
};

/// Which way a sync copies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncDirection {
    /// Local onto the Host.
    Upload,
    /// The Host onto local.
    Download,
    /// Both ways, the newer side wins.
    Newer,
}

impl SyncDirection {
    /// How its transfers settle a file that exists at the destination.
    pub fn conflict_action(self) -> ConflictAction {
        match self {
            Self::Upload | Self::Download => ConflictAction::Overwrite,
            Self::Newer => ConflictAction::OverwriteIfNewer,
        }
    }
}

/// Why a checked entry was left alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncLeft {
    /// The same on both sides.
    Same,
    /// A file on one side, a folder on the other.
    Kind,
    /// Both ways: neither time is later, or one is unknown.
    Undecided,
    /// Only on the destination, and deletes are off.
    NotDeleted,
}

/// What a sync does with the checked entries; paths are relative.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SyncPlan {
    pub upload: Vec<String>,
    pub download: Vec<String>,
    pub remove_remote: Vec<String>,
    pub remove_local: Vec<String>,
    pub left: Vec<LeftEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftEntry {
    pub path: String,
    pub reason: SyncLeft,
}

/// An entry a sync could not delete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFailure {
    pub path: String,
    pub message: String,
}

/// What [`sync_folders`] did.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    /// The transfers queued, one batch.
    pub queued: Vec<TransferId>,
    /// Entries deleted (a folder counts once).
    pub removed: u64,
    pub failures: Vec<SyncFailure>,
    /// Checked entries left alone, by path.
    pub left: Vec<LeftEntry>,
}

/// Sorts the checked `entries` into what to copy, delete and leave.
/// `delete` applies one way only. Fails on a path that is not a plain
/// relative path inside the compared folders.
pub fn plan_sync(
    entries: &[FolderEntry],
    direction: SyncDirection,
    delete: bool,
) -> FsResult<SyncPlan> {
    let mut plan = SyncPlan::default();
    for entry in entries {
        check_relative(&entry.path)?;
        let path = entry.path.clone();
        let leave = |plan: &mut SyncPlan, reason| {
            plan.left.push(LeftEntry {
                path: path.clone(),
                reason,
            })
        };
        match (entry.difference, direction) {
            (Difference::Same, _) => leave(&mut plan, SyncLeft::Same),
            (Difference::Kind, _) => leave(&mut plan, SyncLeft::Kind),
            (Difference::LocalOnly, SyncDirection::Upload | SyncDirection::Newer)
            | (Difference::Size | Difference::Modified, SyncDirection::Upload) => {
                plan.upload.push(path)
            }
            (Difference::RemoteOnly, SyncDirection::Download | SyncDirection::Newer)
            | (Difference::Size | Difference::Modified, SyncDirection::Download) => {
                plan.download.push(path)
            }
            (Difference::RemoteOnly, SyncDirection::Upload) if delete => {
                plan.remove_remote.push(path)
            }
            (Difference::LocalOnly, SyncDirection::Download) if delete => {
                plan.remove_local.push(path)
            }
            (Difference::RemoteOnly | Difference::LocalOnly, _) => {
                leave(&mut plan, SyncLeft::NotDeleted)
            }
            (Difference::Size | Difference::Modified, SyncDirection::Newer) => {
                match newer_side(entry.local.as_ref(), entry.remote.as_ref()) {
                    Some(Side::Local) => plan.upload.push(path),
                    Some(Side::Remote) => plan.download.push(path),
                    None => leave(&mut plan, SyncLeft::Undecided),
                }
            }
        }
    }
    Ok(plan)
}

enum Side {
    Local,
    Remote,
}

/// The side whose modification time is later; `None` when either is
/// unknown or they are equal.
fn newer_side(local: Option<&FileStat>, remote: Option<&FileStat>) -> Option<Side> {
    let (local, remote) = (local?.modified?, remote?.modified?);
    match local.cmp(&remote) {
        std::cmp::Ordering::Greater => Some(Side::Local),
        std::cmp::Ordering::Less => Some(Side::Remote),
        std::cmp::Ordering::Equal => None,
    }
}

/// A comparison's path: `/`-separated names, none empty, `.` or `..`.
fn check_relative(path: &str) -> FsResult<()> {
    let plain = !path.is_empty()
        && !path.contains('\0')
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."));
    if plain {
        Ok(())
    } else {
        Err(FsError::InvalidName)
    }
}

/// Syncs the checked `entries` of a comparison of the local folder
/// `local_root` with the Host's folder `remote_root` ([`plan_sync`]):
/// [`remove_planned`], then [`queue_planned`] on a new batch of `queue`.
#[allow(clippy::too_many_arguments)]
pub async fn sync_folders(
    queue: &TransferQueue,
    remote: RemoteTransfer,
    local_root: &Path,
    remote_root: &str,
    local_files: &dyn RemoteFs,
    entries: &[FolderEntry],
    direction: SyncDirection,
    delete: bool,
) -> FsResult<SyncReport> {
    let plan = plan_sync(entries, direction, delete)?;
    let mut report = remove_planned(&plan, &remote, local_root, remote_root, local_files).await;
    report.queued = queue_planned(
        &queue.batch_answering(direction.conflict_action()),
        &plan,
        &remote,
        local_root,
        remote_root,
    );
    Ok(report)
}

/// Runs `plan`'s deletes, through `local_files` (the local disk as a file
/// browser) and the Host's session, each with [`remove_tree`] (symlinks
/// deleted, never followed). A failed one is reported and the rest go on.
/// The report lists the entries the plan leaves alone; nothing is queued.
pub async fn remove_planned(
    plan: &SyncPlan,
    remote: &RemoteTransfer,
    local_root: &Path,
    remote_root: &str,
    local_files: &dyn RemoteFs,
) -> SyncReport {
    let mut report = SyncReport {
        left: plan.left.clone(),
        ..SyncReport::default()
    };
    if !plan.remove_remote.is_empty() {
        match (remote.open)().await {
            Ok(fs) => {
                for path in &plan.remove_remote {
                    let outcome = remove_tree(fs.as_ref(), &remote_path(remote_root, path)).await;
                    report.record(path, outcome);
                }
            }
            Err(error) => {
                for path in &plan.remove_remote {
                    report.record(path, Err(error.clone()));
                }
            }
        }
    }
    for path in &plan.remove_local {
        let outcome = match local_path(local_root, path).to_str() {
            Some(local) => remove_tree(local_files, local).await,
            None => Err(FsError::InvalidName),
        };
        report.record(path, outcome);
    }
    report
}

/// Queues `plan`'s copies on `batch`, which should be
/// [`TransferQueue::batch_answering`] the direction's
/// [`SyncDirection::conflict_action`]. Each entry's parent folder exists on
/// both sides (a comparison walks only folders on both).
pub fn queue_planned(
    batch: &TransferQueue,
    plan: &SyncPlan,
    remote: &RemoteTransfer,
    local_root: &Path,
    remote_root: &str,
) -> Vec<TransferId> {
    let uploads = plan.upload.iter().map(|path| {
        batch.upload_to(
            remote.clone(),
            local_path(local_root, path),
            remote_path(remote_root, parent(path)),
        )
    });
    let downloads = plan.download.iter().map(|path| {
        batch.download_from(
            remote.clone(),
            remote_path(remote_root, path),
            local_path(local_root, parent(path)),
        )
    });
    uploads.chain(downloads).collect()
}

impl SyncReport {
    fn record(&mut self, path: &str, outcome: FsResult<()>) {
        match outcome {
            Ok(()) => self.removed += 1,
            Err(error) => self.failures.push(SyncFailure {
                path: path.to_owned(),
                message: error.to_string(),
            }),
        }
    }
}

/// The folder holding relative `path` (`""` for the compared folder).
fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

fn local_path(root: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .filter(|part| !part.is_empty())
        .fold(root.to_path_buf(), |path, part| path.join(part))
}

fn remote_path(root: &str, rel: &str) -> String {
    if rel.is_empty() {
        root.to_owned()
    } else {
        join(root, rel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::FileKind;

    fn stat(size: u64, modified: Option<u64>) -> FileStat {
        FileStat {
            kind: FileKind::File,
            size,
            modified,
            permissions: None,
        }
    }

    fn entry(
        path: &str,
        difference: Difference,
        local: Option<u64>,
        remote: Option<u64>,
    ) -> FolderEntry {
        FolderEntry {
            path: path.to_owned(),
            difference,
            local: Some(stat(1, local)),
            remote: Some(stat(2, remote)),
        }
    }

    #[test]
    fn both_ways_an_unknown_or_equal_time_is_left_undecided() {
        let plan = plan_sync(
            &[
                entry("a", Difference::Modified, None, Some(5)),
                entry("b", Difference::Size, Some(5), Some(5)),
                entry("c", Difference::Size, Some(6), Some(5)),
                entry("d", Difference::Modified, Some(4), Some(5)),
            ],
            SyncDirection::Newer,
            false,
        )
        .unwrap();
        assert_eq!(plan.upload, vec!["c".to_owned()]);
        assert_eq!(plan.download, vec!["d".to_owned()]);
        let left: Vec<_> = plan
            .left
            .iter()
            .map(|l| (l.path.as_str(), l.reason))
            .collect();
        assert_eq!(
            left,
            vec![("a", SyncLeft::Undecided), ("b", SyncLeft::Undecided)]
        );
    }

    #[test]
    fn deletes_apply_only_to_entries_on_the_destination_side_alone() {
        let plan = plan_sync(
            &[
                entry("mine", Difference::LocalOnly, Some(1), None),
                entry("theirs", Difference::RemoteOnly, None, Some(1)),
            ],
            SyncDirection::Download,
            true,
        )
        .unwrap();
        assert_eq!(plan.remove_local, vec!["mine".to_owned()]);
        assert_eq!(plan.download, vec!["theirs".to_owned()]);
        assert!(plan.remove_remote.is_empty());
    }

    #[test]
    fn a_path_that_could_leave_the_compared_folders_is_refused() {
        for path in ["", "/abs", "a/../b", "..", "a//b", "./a", "a/"] {
            let result = plan_sync(
                &[entry(path, Difference::LocalOnly, Some(1), None)],
                SyncDirection::Upload,
                false,
            );
            assert!(result.is_err(), "{path:?}");
        }
    }
}
