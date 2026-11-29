use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::fs_util::write_atomically_private;

/// How long Terminal logs are kept. Zero means no limit.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LogRetention {
    /// Remove a log last written more than this many days ago.
    pub days: u32,
    /// Remove the oldest logs while all of them together are larger.
    pub max_total_bytes: u64,
}

impl LogRetention {
    fn is_unlimited(self) -> bool {
        self.days == 0 && self.max_total_bytes == 0
    }
}

/// The Terminal logs this app wrote, kept in an index file of their paths so
/// that cleaning up never touches any other file in a log directory the user
/// chose. Logs that are still being written are never removed.
#[derive(Debug)]
pub struct TerminalLogs {
    index: PathBuf,
    open: Mutex<HashSet<PathBuf>>,
}

#[derive(Serialize, Deserialize)]
struct IndexFile {
    version: u32,
    logs: Vec<PathBuf>,
}

impl TerminalLogs {
    const VERSION: u32 = 1;

    /// The logs listed in the index file at `index` (made on first use).
    pub fn new(index: impl Into<PathBuf>) -> Self {
        Self {
            index: index.into(),
            open: Mutex::new(HashSet::new()),
        }
    }

    /// Adds a log that has just been created and is now being written; once
    /// the returned guard drops, the log is closed and logs are cleaned up
    /// by `retention`.
    pub(super) fn opened(self: &Arc<Self>, path: &Path, retention: LogRetention) -> OpenLog {
        self.add(path);
        OpenLog {
            logs: Arc::clone(self),
            path: path.to_path_buf(),
            retention,
        }
    }

    fn add(&self, path: &Path) {
        let mut open = self.lock();
        open.insert(path.to_path_buf());
        let mut logs = self.read();
        if !logs.iter().any(|log| log == path) {
            logs.push(path.to_path_buf());
            if let Err(error) = self.write(&logs) {
                log::warn!("terminal log index not saved: {error}");
            }
        }
    }

    fn closed(&self, path: &Path, retention: LogRetention) {
        let mut open = self.lock();
        open.remove(path);
        if let Err(error) = self.prune_locked(&open, retention, SystemTime::now()) {
            log::warn!("terminal logs not cleaned up: {error}");
        }
    }

    /// Removes logs last written more than `retention.days` before `now`,
    /// then the oldest while all logs together exceed
    /// `retention.max_total_bytes`. Open logs count toward the total but
    /// stay. Logs already gone are forgotten. Returns the removed paths,
    /// oldest first.
    pub fn prune(&self, retention: LogRetention, now: SystemTime) -> io::Result<Vec<PathBuf>> {
        let open = self.lock();
        self.prune_locked(&open, retention, now)
    }

    fn prune_locked(
        &self,
        open: &HashSet<PathBuf>,
        retention: LogRetention,
        now: SystemTime,
    ) -> io::Result<Vec<PathBuf>> {
        let listed = self.read();
        let mut kept = Vec::new();
        let mut closed = Vec::new();
        let mut total = 0u64;
        for path in &listed {
            let Ok(metadata) = fs::symlink_metadata(path) else {
                continue;
            };
            // Something else took the path's place; leave it alone.
            if !metadata.is_file() {
                continue;
            }
            total += metadata.len();
            if !open.contains(path) {
                let modified = metadata.modified().unwrap_or(now);
                closed.push((modified, metadata.len(), path.clone()));
            }
            kept.push(path.clone());
        }
        let mut removed = Vec::new();
        if !retention.is_unlimited() {
            closed.sort_by_key(|(modified, _, _)| *modified);
            let cutoff = (retention.days > 0).then(|| {
                now.checked_sub(Duration::from_secs(u64::from(retention.days) * 86_400))
                    .unwrap_or(SystemTime::UNIX_EPOCH)
            });
            for (modified, len, path) in closed {
                let expired = cutoff.is_some_and(|cutoff| modified < cutoff);
                let over = retention.max_total_bytes > 0 && total > retention.max_total_bytes;
                if !expired && !over {
                    continue;
                }
                match fs::remove_file(&path) {
                    Ok(()) => {
                        total -= len;
                        kept.retain(|log| *log != path);
                        removed.push(path);
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        kept.retain(|log| *log != path);
                    }
                    Err(error) => log::warn!("terminal log not removed: {error}"),
                }
            }
        }
        if kept != listed {
            self.write(&kept)?;
        }
        Ok(removed)
    }

    /// The listed logs; an index that is missing or cannot be read lists
    /// none, so nothing is removed.
    fn read(&self) -> Vec<PathBuf> {
        fs::read(&self.index)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<IndexFile>(&bytes).ok())
            .filter(|file| file.version == Self::VERSION)
            .map(|file| file.logs)
            .unwrap_or_default()
    }

    fn write(&self, logs: &[PathBuf]) -> io::Result<()> {
        let file = IndexFile {
            version: Self::VERSION,
            logs: logs.to_vec(),
        };
        let bytes = serde_json::to_vec_pretty(&file).map_err(io::Error::other)?;
        write_atomically_private(&self.index, &bytes)
    }

    fn lock(&self) -> MutexGuard<'_, HashSet<PathBuf>> {
        self.open.lock().unwrap_or_else(|error| error.into_inner())
    }
}

/// A log being written; dropping it closes it in [`TerminalLogs`].
pub(super) struct OpenLog {
    logs: Arc<TerminalLogs>,
    path: PathBuf,
    retention: LogRetention,
}

impl Drop for OpenLog {
    fn drop(&mut self) {
        self.logs.closed(&self.path, self.retention);
    }
}
