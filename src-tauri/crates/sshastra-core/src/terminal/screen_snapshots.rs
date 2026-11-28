//! Saved screens: what each Terminal pane showed, kept on disk so a
//! restarted app shows it again (screen history restore).
//!
//! The front end serializes a pane's screen while it is idle and saves it
//! here with the output offset it reached and the grid size it had. Each
//! pane has one file, named by a hash of its pane id, readable only by the
//! user: a screen can show secrets. All files together stay within a total
//! size; the least recently used go first. Saved screens are local to this
//! computer and never part of a Backup or Sync.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::TerminalSize;
use crate::fs_util::write_atomically_private;
use crate::ssh::durable::DurableResume;

/// One pane's saved screen.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSnapshot {
    /// The grid the screen was serialized at; it is written back at this
    /// size, then fitted to the pane.
    pub size: TerminalSize,
    /// The Terminal's output offset the screen had reached.
    pub offset: u64,
    /// The serialized screen and scrollback (escape sequences).
    pub screen: String,
    /// For a Durable Terminal: where its output goes on after this screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub durable: Option<DurableResume>,
    /// What else the front end keeps with the screen (scroll position,
    /// Command marks, Shell integration state); opaque to the core.
    #[serde(default)]
    pub view: serde_json::Value,
}

#[derive(Serialize, Deserialize)]
struct File {
    version: u32,
    #[serde(flatten)]
    snapshot: ScreenSnapshot,
}

const VERSION: u32 = 1;

/// The saved screens in one directory.
pub struct ScreenSnapshots {
    directory: PathBuf,
    limit: u64,
    writes: Mutex<()>,
}

impl ScreenSnapshots {
    /// All saved screens together stay within this many bytes.
    pub const TOTAL_LIMIT: u64 = 32 * 1024 * 1024;

    /// Saved screens live in `directory`, created (private to the user) on
    /// the first save.
    pub fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            limit: Self::TOTAL_LIMIT,
            writes: Mutex::new(()),
        }
    }

    /// Keeps all saved screens within `bytes` instead of [`Self::TOTAL_LIMIT`].
    pub fn with_limit(mut self, bytes: u64) -> Self {
        self.limit = bytes;
        self
    }

    /// Saves `pane`'s screen, replacing the one saved before. Older screens
    /// of other panes are deleted while the total is over the limit; a
    /// screen larger than the whole limit is refused.
    pub fn save(&self, pane: &str, snapshot: &ScreenSnapshot) -> io::Result<()> {
        let bytes = serde_json::to_vec(&File {
            version: VERSION,
            snapshot: snapshot.clone(),
        })?;
        if bytes.len() as u64 > self.limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "the screen is larger than the space for saved screens",
            ));
        }
        let _writes = self.lock();
        self.create_directory()?;
        let path = self.path(pane);
        write_atomically_private(&path, &bytes)?;
        self.make_room(&path)
    }

    /// `pane`'s saved screen, if there is one. A file that cannot be read
    /// as one is deleted.
    pub fn load(&self, pane: &str) -> Option<ScreenSnapshot> {
        let path = self.path(pane);
        let bytes = fs::read(&path).ok()?;
        match serde_json::from_slice::<File>(&bytes) {
            Ok(file) if file.version == VERSION => {
                // Shown again: the least recently used screens make room first.
                if let Ok(file) = fs::File::options().write(true).open(&path) {
                    let _ = file.set_modified(SystemTime::now());
                }
                Some(file.snapshot)
            }
            _ => {
                let _writes = self.lock();
                let _ = fs::remove_file(&path);
                None
            }
        }
    }

    /// Deletes `pane`'s saved screen (its pane closed).
    pub fn delete(&self, pane: &str) -> io::Result<()> {
        let _writes = self.lock();
        remove(&self.path(pane))
    }

    /// Deletes every saved screen except those of `panes` (the panes a
    /// restarted app shows), and anything else in the directory.
    pub fn retain<'a>(&self, panes: impl IntoIterator<Item = &'a str>) -> io::Result<()> {
        let keep: Vec<PathBuf> = panes.into_iter().map(|pane| self.path(pane)).collect();
        let _writes = self.lock();
        for path in self.entries()? {
            if !keep.contains(&path) {
                remove(&path)?;
            }
        }
        Ok(())
    }

    /// Deletes every saved screen.
    pub fn clear(&self) -> io::Result<()> {
        self.retain([])
    }

    fn path(&self, pane: &str) -> PathBuf {
        let hash = Sha256::digest(pane.as_bytes());
        let name: String = hash[..16].iter().map(|b| format!("{b:02x}")).collect();
        self.directory.join(format!("{name}.json"))
    }

    fn create_directory(&self) -> io::Result<()> {
        fs::create_dir_all(&self.directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.directory, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    /// Deletes the least recently used screens, never `newest`, until all fit.
    fn make_room(&self, newest: &Path) -> io::Result<()> {
        let mut files: Vec<(SystemTime, u64, PathBuf)> = self
            .entries()?
            .into_iter()
            .filter_map(|path| {
                let metadata = fs::metadata(&path).ok()?;
                let used = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                Some((used, metadata.len(), path))
            })
            .collect();
        let mut total: u64 = files.iter().map(|(_, len, _)| len).sum();
        files.sort_by_key(|(used, _, _)| *used);
        for (_, len, path) in files {
            if total <= self.limit {
                break;
            }
            if path != newest {
                remove(&path)?;
                total -= len;
            }
        }
        Ok(())
    }

    fn entries(&self) -> io::Result<Vec<PathBuf>> {
        match fs::read_dir(&self.directory) {
            Ok(entries) => entries
                .map(|entry| entry.map(|entry| entry.path()))
                .collect(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.writes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}
