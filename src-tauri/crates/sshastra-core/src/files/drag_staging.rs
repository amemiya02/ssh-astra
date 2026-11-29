//! Staged drags out (ADR 0008): files and folders dragged out of a File
//! panel that no file promise can carry are downloaded first, each drag into
//! an empty folder of its own inside a [`RunFolder`], and the system drag then
//! offers what that folder holds.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::run_folder::RunFolder;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct DragStageId(u64);

pub struct DragStaging {
    run: RunFolder,
    next: AtomicU64,
    open: Mutex<HashSet<DragStageId>>,
    closed: Mutex<bool>,
}

impl DragStaging {
    pub fn new(run: RunFolder) -> Self {
        Self {
            run,
            next: AtomicU64::new(1),
            open: Mutex::new(HashSet::new()),
            closed: Mutex::new(false),
        }
    }

    /// A new, empty folder to download one drag's files into.
    pub fn create(&self) -> std::io::Result<(DragStageId, PathBuf)> {
        let closed = self.closed.lock().unwrap_or_else(|p| p.into_inner());
        if *closed {
            return Err(std::io::Error::other("the app is closing"));
        }
        let id = DragStageId(self.next.fetch_add(1, Ordering::Relaxed));
        let folder = self.folder(id);
        std::fs::create_dir_all(&folder)?;
        self.lock().insert(id);
        Ok((id, folder))
    }

    /// The absolute paths of what the drag's folder holds, by name; `None`
    /// once discarded (or never made).
    pub fn items(&self, id: DragStageId) -> Option<Vec<PathBuf>> {
        if !self.lock().contains(&id) {
            return None;
        }
        let mut items: Vec<PathBuf> = std::fs::read_dir(self.folder(id))
            .ok()?
            .flatten()
            .map(|entry| entry.path())
            .collect();
        items.sort();
        Some(items)
    }

    /// Deletes the drag's folder and what it holds.
    pub fn discard(&self, id: DragStageId) {
        if self.lock().remove(&id) {
            let _ = std::fs::remove_dir_all(self.folder(id));
        }
    }

    /// Deletes every staged drag with the run folder. For app exit.
    pub fn close(&self) {
        *self.closed.lock().unwrap_or_else(|p| p.into_inner()) = true;
        self.lock().clear();
        self.run.close();
    }

    fn folder(&self, id: DragStageId) -> PathBuf {
        self.run.path().join(id.0.to_string())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashSet<DragStageId>> {
        self.open.lock().unwrap_or_else(|p| p.into_inner())
    }
}
