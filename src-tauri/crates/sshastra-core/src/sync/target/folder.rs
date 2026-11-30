//! The folder target: the sync file in a folder the user picked, usually one
//! a sync service shares between computers. The revision is the file's
//! SHA-256. Writers on this computer are caught by comparing it just before
//! the rename; writers elsewhere race through the sync service, which leaves
//! conflicted copies that `read` returns as `others`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};

use super::{Revision, SyncTarget, SyncTargetError, Versioned, SYNC_FILE_NAME};
use crate::ssh::BoxFuture;

const PREFIX: &str = "sshastra-sync";
const EXTENSION: &str = ".sshastra-backup";

#[derive(Clone)]
pub struct FolderTarget {
    dir: PathBuf,
    /// Copies the last read returned, with their revisions: a successful
    /// write deletes those still unchanged.
    copies_read: Arc<Mutex<Vec<(PathBuf, Revision)>>>,
}

impl FolderTarget {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            copies_read: Arc::default(),
        }
    }

    fn file(&self) -> PathBuf {
        self.dir.join(SYNC_FILE_NAME)
    }

    fn check_dir(&self) -> Result<(), SyncTargetError> {
        match fs::metadata(&self.dir) {
            Ok(meta) if meta.is_dir() => Ok(()),
            Ok(_) => Err(SyncTargetError::NotFound),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Err(SyncTargetError::NotFound),
            Err(e) => Err(e.into()),
        }
    }

    fn read_blocking(&self) -> Result<Option<Versioned>, SyncTargetError> {
        self.check_dir()?;
        let Some(bytes) = read_if_present(&self.file())? else {
            *self.copies().lock().unwrap_or_else(|p| p.into_inner()) = Vec::new();
            return Ok(None);
        };
        let mut copies = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == SYNC_FILE_NAME || !name.starts_with(PREFIX) || !name.ends_with(EXTENSION) {
                continue;
            }
            if let Some(copy) = read_if_present(&entry.path())? {
                copies.push((entry.path(), copy));
            }
        }
        copies.sort_by(|a, b| a.0.cmp(&b.0));
        *self.copies().lock().unwrap_or_else(|p| p.into_inner()) = copies
            .iter()
            .map(|(path, bytes)| (path.clone(), revision_of(bytes)))
            .collect();
        Ok(Some(Versioned {
            revision: revision_of(&bytes),
            bytes,
            others: copies.into_iter().map(|(_, bytes)| bytes).collect(),
        }))
    }

    fn write_blocking(
        &self,
        bytes: &[u8],
        expected: Option<&Revision>,
    ) -> Result<Revision, SyncTargetError> {
        self.check_dir()?;
        let tmp = self
            .dir
            .join(format!(".{PREFIX}-{}.tmp", uuid::Uuid::new_v4().simple()));
        let result = (|| {
            // One writable handle: Windows refuses to flush a read-only one.
            let mut file = fs::File::create(&tmp)?;
            io::Write::write_all(&mut file, bytes)?;
            file.sync_all()?;
            drop(file);
            let current = read_if_present(&self.file())?.map(|bytes| revision_of(&bytes));
            if current.as_ref() != expected {
                return Err(SyncTargetError::Conflict);
            }
            fs::rename(&tmp, self.file())?;
            Ok(revision_of(bytes))
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
            return result;
        }
        let copies = std::mem::take(&mut *self.copies().lock().unwrap_or_else(|p| p.into_inner()));
        for (path, revision) in copies {
            let unchanged = read_if_present(&path)
                .ok()
                .flatten()
                .is_some_and(|bytes| revision_of(&bytes) == revision);
            if unchanged {
                let _ = fs::remove_file(path);
            }
        }
        result
    }

    fn copies(&self) -> &Mutex<Vec<(PathBuf, Revision)>> {
        &self.copies_read
    }
}

impl SyncTarget for FolderTarget {
    fn read(&self) -> BoxFuture<'_, Result<Option<Versioned>, SyncTargetError>> {
        let target = self.clone();
        Box::pin(blocking(move || target.read_blocking()))
    }

    fn write<'a>(
        &'a self,
        bytes: &'a [u8],
        expected: Option<&'a Revision>,
    ) -> BoxFuture<'a, Result<Revision, SyncTargetError>> {
        let target = self.clone();
        let bytes = bytes.to_vec();
        let expected = expected.cloned();
        Box::pin(blocking(move || {
            target.write_blocking(&bytes, expected.as_ref())
        }))
    }
}

/// Runs file system work off the async threads: a network folder can block.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, SyncTargetError> + Send + 'static,
) -> Result<T, SyncTargetError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| SyncTargetError::Io(io::Error::other(e)))?
}

fn read_if_present(path: &Path) -> Result<Option<Vec<u8>>, SyncTargetError> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn revision_of(bytes: &[u8]) -> Revision {
    Revision(
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    )
}
