//! A temp folder that belongs to one run of the app. Each run keeps its temp
//! files in a folder of its own under a stable base, marked as in use by a
//! locked `.lock` file that ends with the process. Starting a run deletes the
//! folders under the same base whose lock nobody holds (a run that crashed or
//! exited without cleaning up), and [`RunFolder::close`] deletes its own.
//! Remote edits and staged drags out each use one.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The file in a run folder whose lock says its run is still going.
const RUN_LOCK: &str = ".lock";

pub struct RunFolder {
    path: PathBuf,
    /// Released before the folder is deleted (Windows cannot delete an open file).
    lock: Mutex<Option<File>>,
}

impl RunFolder {
    /// Deletes the ended run folders under `base`, then makes and locks a
    /// new one for this run.
    pub fn start(base: impl AsRef<Path>) -> std::io::Result<Self> {
        let base = base.as_ref();
        std::fs::create_dir_all(base)?;
        remove_ended_runs(base);
        let path = base.join(format!("{}-{}", std::process::id(), uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path)?;
        let lock = File::create(path.join(RUN_LOCK))?;
        lock.try_lock().map_err(std::io::Error::other)?;
        Ok(Self {
            path,
            lock: Mutex::new(Some(lock)),
        })
    }

    /// A folder with no lock, for when [`start`](Self::start) failed: the
    /// next run deletes it.
    pub fn unlocked(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Mutex::new(None),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Unlocks and deletes the folder with everything in it. For app exit.
    pub fn close(&self) {
        drop(self.lock.lock().unwrap_or_else(|p| p.into_inner()).take());
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Deletes each run folder under `base` whose lock nobody holds.
fn remove_ended_runs(base: &Path) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let ended = match File::open(dir.join(RUN_LOCK)) {
            // Locked by a live run: `try_lock` fails.
            Ok(lock) => lock.try_lock().is_ok(),
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
        if ended {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
