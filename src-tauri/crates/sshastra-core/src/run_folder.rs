//! A temp folder that belongs to one run of the app. Each run keeps its temp
//! files in a folder of its own under a stable base, marked as in use by a
//! locked `.lock` file that ends with the process. Starting a run deletes the
//! folders under the same base whose lock nobody holds (a run that crashed or
//! exited without cleaning up), and [`RunFolder::close`] deletes its own.
//! Remote edits and staged drags out each use one.
//!
//! The base usually sits in a temp directory other local users can write to
//! (`/tmp` on Linux), so it must be a real folder this user owns, never a link
//! (refused otherwise), and it and every run folder are private (0700).
//! Cleaning never follows a link.

use crate::util::MutexExt;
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
        private_base(base)?;
        remove_ended_runs(base);
        let path = base.join(format!("{}-{}", std::process::id(), uuid::Uuid::new_v4()));
        new_private_dir(&path)?;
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
        drop(self.lock.lock_or_recover().take());
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// A new private folder of its own in the temp directory, for when
/// [`RunFolder::start`] refused its base: nothing else can be at that path
/// (made with no parents, failing if anything is there already).
pub fn private_temp_dir(prefix: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "{prefix}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    if let Err(e) = new_private_dir(&path) {
        eprintln!("temp folder {}: {e}", path.display());
    }
    path
}

/// Makes `base` if missing, then checks it is a folder (not a link) that this
/// user owns, and makes it private.
fn private_base(base: &Path) -> std::io::Result<()> {
    if let Some(parent) = base.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match new_private_dir(base) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let meta = std::fs::symlink_metadata(base)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(std::io::Error::other(format!(
            "{} is not a folder of its own",
            base.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.uid() != rustix::process::geteuid().as_raw() {
            return Err(std::io::Error::other(format!(
                "{} belongs to another user",
                base.display()
            )));
        }
        if meta.mode() & 0o077 != 0 {
            std::fs::set_permissions(base, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

/// Makes one folder (no parents), private to this user, failing if anything
/// is at `path` already.
fn new_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    let builder = {
        let mut builder = std::fs::DirBuilder::new();
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
    };
    #[cfg(not(unix))]
    let builder = std::fs::DirBuilder::new();
    builder.create(path)
}

/// Deletes each run folder under `base` whose lock nobody holds. Entries that
/// are not folders (links included) are left alone.
fn remove_ended_runs(base: &Path) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        // `file_type` does not follow links.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn base_and_run_folders_are_private() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("base");
        let run = RunFolder::start(&base).unwrap();
        assert_eq!(mode(&base), 0o700);
        assert_eq!(mode(run.path()), 0o700);
    }

    #[test]
    fn a_shared_base_is_made_private() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("base");
        std::fs::create_dir(&base).unwrap();
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o777)).unwrap();
        RunFolder::start(&base).unwrap();
        assert_eq!(mode(&base), 0o700);
    }

    #[test]
    fn a_linked_base_is_refused_and_its_target_kept() {
        let temp = tempfile::tempdir().unwrap();
        let victim = temp.path().join("victim");
        std::fs::create_dir_all(victim.join("documents")).unwrap();
        std::fs::write(victim.join("documents/keep.txt"), "keep").unwrap();
        let base = temp.path().join("base");
        std::os::unix::fs::symlink(&victim, &base).unwrap();
        assert!(RunFolder::start(&base).is_err());
        assert!(victim.join("documents/keep.txt").exists());
    }

    #[test]
    fn cleaning_never_follows_a_link() {
        let temp = tempfile::tempdir().unwrap();
        let victim = temp.path().join("victim");
        std::fs::create_dir_all(&victim).unwrap();
        std::fs::write(victim.join("keep.txt"), "keep").unwrap();
        let base = temp.path().join("base");
        RunFolder::start(&base).unwrap().close();
        std::os::unix::fs::symlink(&victim, base.join("linked-run")).unwrap();
        RunFolder::start(&base).unwrap();
        assert!(victim.join("keep.txt").exists());
    }

    #[test]
    fn a_fallback_folder_is_new_and_private() {
        let path = private_temp_dir("sshastra-run-folder-test");
        assert_eq!(mode(&path), 0o700);
        std::fs::remove_dir(&path).unwrap();
    }
}
