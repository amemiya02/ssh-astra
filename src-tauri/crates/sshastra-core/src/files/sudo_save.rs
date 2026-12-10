//! A single save through an elevated session (ADR 0005, "Save with sudo"):
//! ordinary files are written in place, so they keep their owner, group and
//! mode; a sudoers file is checked first and replaced only if it passes.

use tokio::io::AsyncWriteExt;

use super::{join, FsError, FsResult, RemoteFs};
use crate::ssh::BoxFuture;

/// The directories whose direct children `sudo` reads as policy.
const SUDOERS_DIRS: [&str; 2] = ["/etc/sudoers.d/", "/usr/local/etc/sudoers.d/"];
const SUDOERS_FILES: [&str; 2] = ["/etc/sudoers", "/usr/local/etc/sudoers"];

/// Whether `canonical` (a path with links resolved) is sudo policy:
/// `/etc/sudoers`, `/usr/local/etc/sudoers`, or a direct child of their
/// `sudoers.d` directories (including macOS's `/private/etc/...` canonical path).
pub fn is_sudoers(canonical: &str) -> bool {
    let normalized = canonical
        .strip_prefix("/private")
        .filter(|rest| rest.starts_with("/etc/"))
        .unwrap_or(canonical);
    SUDOERS_FILES.contains(&normalized)
        || SUDOERS_DIRS.iter().any(|dir| {
            normalized
                .strip_prefix(dir)
                .is_some_and(|name| !name.is_empty() && !name.contains('/'))
        })
}

/// Checks a candidate sudoers file before anything is replaced; fails with
/// [`FsError::SudoersInvalid`] holding the checker's output.
pub trait SudoersCheck: Send + Sync {
    fn check<'a>(&'a self, contents: &'a [u8]) -> BoxFuture<'a, FsResult<()>>;
}

/// Writes `contents` to `path` through the elevated session `fs`. A sudoers
/// target ([`is_sudoers`]) passes `check` first, then replaces the file
/// atomically with a sibling carrying the original's mode, owner and group;
/// anything else is truncated and written in place.
pub async fn save_as_root(
    fs: &dyn RemoteFs,
    check: &dyn SudoersCheck,
    path: &str,
    contents: &[u8],
) -> FsResult<()> {
    let canonical = fs.canonicalize(path).await?;
    if !is_sudoers(&canonical) {
        return fs.write_file(path, contents).await;
    }
    check.check(contents).await?;
    replace_sudoers(fs, &canonical, contents).await
}

async fn replace_sudoers(fs: &dyn RemoteFs, path: &str, contents: &[u8]) -> FsResult<()> {
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    let parent = if parent.is_empty() { "/" } else { parent };
    let original = fs
        .list_dir(parent)
        .await?
        .into_iter()
        .find(|entry| entry.name == name)
        .ok_or_else(|| FsError::NotFound(path.to_owned()))?;
    // A name with a `.`: sudo's `includedir` skips it while it exists.
    let sibling = join(
        parent,
        &format!(".{name}.sshastra-{}", uuid::Uuid::new_v4().simple()),
    );
    let result = async {
        let mut writer = fs.create_new(&sibling, true).await?;
        let io = |e: std::io::Error| FsError::Protocol(format!("{sibling}: {e}"));
        writer.write_all(contents).await.map_err(io)?;
        writer.shutdown().await.map_err(io)?;
        fs.set_ownership(&sibling, original.uid, original.gid)
            .await?;
        if let Some(mode) = original.permissions {
            fs.set_permissions(&sibling, mode).await?;
        }
        fs.publish_atomic(&sibling, path, true, &|| true).await?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = fs.remove_file(&sibling).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sudo_policy_is_the_sudoers_files_and_their_directories_children() {
        for path in [
            "/etc/sudoers",
            "/usr/local/etc/sudoers",
            "/etc/sudoers.d/admins",
            "/usr/local/etc/sudoers.d/90-cloud",
        ] {
            assert!(is_sudoers(path), "{path}");
        }
        for path in [
            "/etc/sudoers.d",
            "/etc/sudoers.d/",
            "/etc/sudoers.d/sub/file",
            "/etc/sudoers.bak",
            "/etc/sudo.conf",
            "/home/me/sudoers",
            "/etc/hosts",
        ] {
            assert!(!is_sudoers(path), "{path}");
        }
    }
}
