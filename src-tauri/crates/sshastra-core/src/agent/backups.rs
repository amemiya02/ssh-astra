//! Backups of the files agent writes replace. Before an approved write is
//! published, the file it replaces is copied to `~/.sshastra/agent-backups/`
//! on the Host (folder 0700, files 0600), which the sensitive path rules keep
//! from every agent tool. A write whose backup fails does not happen. Only
//! the user restores a backup ([`restore_backup`], from the activity log).

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use super::{is_sensitive, sha256_hex, FileWritePublication, ReviewOutcome};
use crate::files::{FileKind, FsError, FsResult, RemoteFs, StagedRemoteWrite, READ_FILE_LIMIT};

/// Under the Host user's home directory.
const APP_FOLDER: &str = ".sshastra";
const BACKUP_FOLDER: &str = "agent-backups";
/// Backups kept per Host; older ones go when a new one is made.
pub const BACKUPS_KEPT: usize = 50;
/// Days a backup is kept.
pub const BACKUP_DAYS: u64 = 30;
/// A replaced file larger than this cannot be backed up, so it is not replaced.
pub const BACKUP_BYTE_LIMIT: u64 = READ_FILE_LIMIT;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const RECORD_BYTE_LIMIT: usize = 16 * 1024;

/// Names one backup on its Host: the time it was made (milliseconds since the
/// epoch, 16 digits) and a random part, so names sort by age.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct BackupId(String);

impl BackupId {
    fn new(now: SystemTime) -> Self {
        Self(format!("{:016}-{}", millis(now), Uuid::new_v4().simple()))
    }

    fn millis(&self) -> u64 {
        self.0[..16].parse().unwrap_or(0)
    }

    fn data_name(&self) -> String {
        format!("{}.data", self.0)
    }

    fn record_name(&self) -> String {
        format!("{}.json", self.0)
    }

    /// The backup a folder entry belongs to, and whether it is the record.
    fn of_file(name: &str) -> Option<(Self, bool)> {
        let (id, record) = match name.rsplit_once('.')? {
            (id, "json") => (id, true),
            (id, "data") => (id, false),
            _ => return None,
        };
        Self::try_from(id.to_owned()).ok().map(|id| (id, record))
    }
}

impl TryFrom<String> for BackupId {
    type Error = &'static str;

    fn try_from(id: String) -> Result<Self, Self::Error> {
        let valid = id.len() == 16 + 1 + 32
            && id.is_ascii()
            && id[..16].bytes().all(|byte| byte.is_ascii_digit())
            && id.as_bytes()[16] == b'-'
            && id[17..]
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        if valid {
            Ok(Self(id))
        } else {
            Err("invalid backup id")
        }
    }
}

impl From<BackupId> for String {
    fn from(id: BackupId) -> Self {
        id.0
    }
}

/// What a backup was taken of, saved beside its contents.
#[derive(Serialize, Deserialize)]
struct BackupRecord {
    path: String,
    size: u64,
}

/// An approved write staged beside its destination, with the file it
/// replaces already backed up. Dropping it discards the stage.
pub struct BackedUpWrite {
    stage: StagedRemoteWrite,
    backup: Option<BackupId>,
}

/// Why an approved write was not staged.
#[derive(Debug)]
pub enum PrepareError {
    /// The file at the path is not the one reviewed (`replaces`).
    Changed,
    Failed(FsError),
}

impl PrepareError {
    pub fn outcome(&self) -> ReviewOutcome {
        match self {
            Self::Changed => ReviewOutcome::FileChanged,
            Self::Failed(_) => ReviewOutcome::WriteFailed,
        }
    }
}

impl From<FsError> for PrepareError {
    fn from(error: FsError) -> Self {
        Self::Failed(error)
    }
}

impl BackedUpWrite {
    /// Stages `bytes` for `path`, then backs up the file there (none when the
    /// write creates the file). `replaces` is the SHA-256 of the file the
    /// review showed (`None`: none was there); anything else there refuses
    /// the write. Publishing checks that the file did not change meanwhile,
    /// so the backup holds what the write replaces.
    pub async fn prepare(
        fs: Arc<dyn RemoteFs>,
        path: &str,
        bytes: &[u8],
        replaces: Option<&str>,
        now: SystemTime,
    ) -> Result<Self, PrepareError> {
        let stage = StagedRemoteWrite::prepare(fs.clone(), path, bytes).await?;
        let backup = match (stage.replaces(), replaces) {
            (false, None) => None,
            (true, Some(reviewed)) => match back_up(fs.as_ref(), path, reviewed, now).await {
                Ok(id) => Some(id),
                Err(error) => {
                    stage.abandon().await;
                    return Err(error);
                }
            },
            _ => {
                stage.abandon().await;
                return Err(PrepareError::Changed);
            }
        };
        Ok(Self { stage, backup })
    }

    pub fn backup(&self) -> Option<&BackupId> {
        self.backup.as_ref()
    }

    /// Publishes the write; `authorized` is checked just before the rename,
    /// where `publication` starts. The backup is noted on `publication`.
    pub async fn publish(
        self,
        authorized: &(dyn Fn() -> bool + Sync),
        publication: &FileWritePublication,
    ) -> ReviewOutcome {
        if let Some(backup) = self.backup {
            publication.backed_up(backup);
        }
        let before_rename = || {
            if !authorized() {
                return false;
            }
            publication.start();
            true
        };
        match self.stage.publish(&before_rename).await {
            Ok(true) => ReviewOutcome::Written,
            Ok(false) => ReviewOutcome::Unavailable,
            Err(_) => publication.interrupted(ReviewOutcome::WriteFailed),
        }
    }
}

/// Puts a backup's contents back at the path it was taken of, replacing what
/// is there now. Returns that path.
pub async fn restore_backup(fs: Arc<dyn RemoteFs>, id: &BackupId) -> FsResult<String> {
    let folder = backup_folder(fs.as_ref()).await?;
    let record = fs
        .read_file(&format!("{folder}/{}", id.record_name()))
        .await?;
    let record: BackupRecord = (record.len() <= RECORD_BYTE_LIMIT)
        .then(|| serde_json::from_slice(&record).ok())
        .flatten()
        .filter(|record: &BackupRecord| record.path.starts_with('/'))
        .ok_or_else(|| FsError::Protocol("The backup record is damaged".into()))?;
    if is_sensitive(&record.path) {
        return Err(FsError::PermissionDenied(record.path));
    }
    if let Ok(resolved) = fs.canonicalize(&record.path).await {
        if is_sensitive(&resolved) {
            return Err(FsError::PermissionDenied(record.path));
        }
    } else if let Some((folder, name)) = record.path.rsplit_once('/') {
        let parent = if folder.is_empty() { "/" } else { folder };
        if let Ok(resolved_parent) = fs.canonicalize(parent).await {
            if is_sensitive(&format!("{resolved_parent}/{name}")) {
                return Err(FsError::PermissionDenied(record.path));
            }
        }
    }
    let bytes = fs
        .read_file(&format!("{folder}/{}", id.data_name()))
        .await?;
    if bytes.len() as u64 != record.size {
        return Err(FsError::Protocol("The backup is incomplete".into()));
    }
    let stage = StagedRemoteWrite::prepare(fs, &record.path, &bytes).await?;
    if stage.publish(&|| true).await? {
        Ok(record.path)
    } else {
        Err(FsError::Cancelled)
    }
}

async fn backup_folder(fs: &dyn RemoteFs) -> FsResult<String> {
    let home = fs.home().await?;
    Ok(format!(
        "{}/{APP_FOLDER}/{BACKUP_FOLDER}",
        home.trim_end_matches('/')
    ))
}

/// Copies the regular file at `path` into the backup folder, then removes
/// backups past the kept count and age. A file whose SHA-256 is not
/// `reviewed` is not backed up ([`PrepareError::Changed`]).
async fn back_up(
    fs: &dyn RemoteFs,
    path: &str,
    reviewed: &str,
    now: SystemTime,
) -> Result<BackupId, PrepareError> {
    let home = fs.home().await?;
    let app = format!("{}/{APP_FOLDER}", home.trim_end_matches('/'));
    private_folder(fs, &app).await?;
    let folder = format!("{app}/{BACKUP_FOLDER}");
    private_folder(fs, &folder).await?;
    if fs.lstat(path).await?.size > BACKUP_BYTE_LIMIT {
        return Err(FsError::TooLarge {
            path: path.to_owned(),
            limit: BACKUP_BYTE_LIMIT,
        }
        .into());
    }
    let bytes = fs.read_file(path).await?;
    if sha256_hex(&bytes) != reviewed {
        return Err(PrepareError::Changed);
    }
    let id = BackupId::new(now);
    let record = serde_json::to_vec(&BackupRecord {
        path: path.to_owned(),
        size: bytes.len() as u64,
    })
    .map_err(|error| FsError::Protocol(error.to_string()))?;
    let data = format!("{folder}/{}", id.data_name());
    let saved = async {
        write_private(fs, &data, &bytes).await?;
        // The record comes last: a backup without one is unfinished.
        write_private(fs, &format!("{folder}/{}", id.record_name()), &record).await
    }
    .await;
    if let Err(error) = saved {
        let _ = fs
            .remove_file(&format!("{folder}/{}", id.record_name()))
            .await;
        let _ = fs.remove_file(&data).await;
        return Err(error.into());
    }
    // Retention is tidying; a failure here leaves it to the next backup.
    let _ = prune(fs, &folder, now).await;
    Ok(id)
}

/// Creates `path` with mode 0700, or checks that it is a folder (not a link).
async fn private_folder(fs: &dyn RemoteFs, path: &str) -> FsResult<()> {
    match fs.create_dir(path).await {
        Ok(()) => fs.set_permissions(path, 0o700).await,
        Err(FsError::AlreadyExists(_)) => match fs.lstat(path).await?.kind {
            FileKind::Dir => Ok(()),
            _ => Err(FsError::NotADirectory(path.to_owned())),
        },
        Err(error) => Err(error),
    }
}

async fn write_private(fs: &dyn RemoteFs, path: &str, bytes: &[u8]) -> FsResult<()> {
    let mut writer = fs.create_new_sized(path, true, bytes.len() as u64).await?;
    let io = |error: std::io::Error| FsError::Io(format!("{path}: {error}"));
    writer.write_all(bytes).await.map_err(io)?;
    writer.shutdown().await.map_err(io)
}

/// Keeps the newest [`BACKUPS_KEPT`] backups made within [`BACKUP_DAYS`];
/// an unfinished one is removed once it is past that age.
async fn prune(fs: &dyn RemoteFs, folder: &str, now: SystemTime) -> FsResult<()> {
    let cutoff = millis(now).saturating_sub(BACKUP_DAYS * DAY_MS);
    let mut backups: Vec<(BackupId, bool)> = Vec::new();
    for entry in fs.list_dir(folder).await? {
        let Some((id, record)) = BackupId::of_file(&entry.name) else {
            continue;
        };
        match backups.iter_mut().find(|(known, _)| *known == id) {
            Some((_, finished)) => *finished |= record,
            None => backups.push((id, record)),
        }
    }
    backups.sort_by(|(a, _), (b, _)| b.0.cmp(&a.0));
    let mut kept = 0;
    for (id, finished) in backups {
        let keep = id.millis() >= cutoff && (!finished || kept < BACKUPS_KEPT);
        if keep {
            kept += usize::from(finished);
            continue;
        }
        for name in [id.record_name(), id.data_name()] {
            match fs.remove_file(&format!("{folder}/{name}")).await {
                Ok(()) | Err(FsError::NotFound(_)) => {}
                Err(error) => return Err(error),
            }
        }
    }
    Ok(())
}

fn millis(now: SystemTime) -> u64 {
    now.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::BackupId;

    #[test]
    fn only_well_formed_ids_name_a_backup() {
        assert!(BackupId::try_from(format!("{:016}-{}", 5, "a".repeat(32))).is_ok());
        for id in [
            String::new(),
            "../../.ssh/id_rsa".into(),
            format!("{:016}-{}", 5, "A".repeat(32)),
            format!("{:015}-{}", 5, "a".repeat(33)),
            format!("{:016}-{}/", 5, "a".repeat(31)),
        ] {
            assert!(BackupId::try_from(id).is_err());
        }
    }
}
