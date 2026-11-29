//! Backup files on disk: a sync document sealed in the container and written
//! atomically, readable only by its owner.

use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use super::container::{self, ContainerError, MAX_FILE_SIZE};
use super::document::{DocumentError, SyncDocument};
use crate::fs_util::write_atomically_private;

/// A Backup file's extension, without the dot.
pub const BACKUP_EXTENSION: &str = "sshastra-backup";

#[derive(Debug, thiserror::Error)]
pub enum BackupError {
    #[error("could not access the Backup file: {0}")]
    Io(#[from] io::Error),
    #[error(transparent)]
    Container(#[from] ContainerError),
    #[error(transparent)]
    Document(#[from] DocumentError),
}

/// Encrypts `document` under `passphrase` and writes it to `path`.
pub fn export_to(
    path: &Path,
    passphrase: &str,
    document: &SyncDocument,
) -> Result<(), BackupError> {
    let file = container::seal(passphrase, &document.to_json())?;
    write_atomically_private(path, &file)?;
    Ok(())
}

/// The document in the Backup at `path`. A file over 16 MiB is refused
/// without reading it.
pub fn read_from(path: &Path, passphrase: &str) -> Result<SyncDocument, BackupError> {
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(MAX_FILE_SIZE as u64 + 1)
        .read_to_end(&mut bytes)?;
    let payload = container::open(passphrase, &bytes)?;
    Ok(SyncDocument::from_json(&payload)?)
}

/// Milliseconds since the epoch, for `writtenAt` / `modifiedAt`.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// This computer's name, for `writtenBy` / `modifiedBy`.
pub fn device_name() -> String {
    #[cfg(unix)]
    let name = rustix::system::uname()
        .nodename()
        .to_string_lossy()
        .into_owned();
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").unwrap_or_default();
    #[cfg(not(any(unix, windows)))]
    let name = String::new();
    let name = name.trim();
    let name = name.strip_suffix(".local").unwrap_or(name);
    if name.is_empty() {
        "SSH Astra".to_owned()
    } else {
        name.to_owned()
    }
}
