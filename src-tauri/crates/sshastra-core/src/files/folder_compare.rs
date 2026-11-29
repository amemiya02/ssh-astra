//! Folder comparison: a local folder against a remote one, entry by entry,
//! by kind, size and modification time ([`compare`]).
//!
//! [`compare_listings`] is the pure part: one folder's entries on both sides
//! in, its differences and the subfolders to look into out.
//! [`compare_folders`] walks both trees with it, listing each folder on both
//! sides at once, and stops when cancelled.
//!
//! - Entries are keyed by their path relative to the compared folders
//!   (`/`-separated), which is stable for a later sync to act on.
//! - A folder on both sides gets no entry of its own; its contents are
//!   compared. A folder on one side only is one entry and is not walked.
//! - Symlinks to files compare as the files they point to; symlinks to
//!   folders (they could loop), dangling links, sockets, devices and FIFOs
//!   are left out, as transfers leave them out.
//! - Entries the exclude rules match ([`ExcludeRules`], relative to the
//!   compared folders) are left out on both sides and counted.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

use super::{
    compare, join, Comparison, ExcludeRules, FileEntry, FileKind, FileStat, FsError, FsResult,
    LocalFs, RemoteFs,
};

/// How an entry differs between the local and the remote folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Difference {
    /// Only the local folder has it.
    LocalOnly,
    /// Only the remote folder has it.
    RemoteOnly,
    /// Files of different sizes.
    Size,
    /// Files of the same size whose modification times differ (or either is
    /// unknown).
    Modified,
    /// A file on one side, a folder on the other.
    Kind,
    /// Files of the same size and modification time.
    Same,
}

/// One compared entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    /// Relative to the compared folders, `/`-separated; unique in a
    /// comparison.
    pub path: String,
    pub difference: Difference,
    /// The local entry's metadata (`kind` is `file` or `dir`); `None` when
    /// only the remote folder has it.
    pub local: Option<FileStat>,
    pub remote: Option<FileStat>,
}

/// The result of [`compare_folders`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderComparison {
    /// Sorted by `path`.
    pub entries: Vec<FolderEntry>,
    /// Entries the exclude rules left out (an excluded folder counts once).
    pub excluded: u64,
}

/// One folder's comparison: what [`compare_listings`] returns.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ListingComparison {
    pub entries: Vec<FolderEntry>,
    /// Subfolders on both sides, relative, to compare next.
    pub folders: Vec<String>,
    pub excluded: u64,
}

/// Compares the entries of the folder `dir` (relative, `""` for the
/// compared folders themselves) on both sides. Entries must already have
/// their symlinks to files resolved: anything but a file or a folder is
/// left out.
pub fn compare_listings(
    dir: &str,
    local: &[FileEntry],
    remote: &[FileEntry],
    exclude: &ExcludeRules,
) -> ListingComparison {
    let mut names: BTreeMap<&str, (Option<FileStat>, Option<FileStat>)> = BTreeMap::new();
    for entry in local {
        if let Some(stat) = comparable(entry) {
            names.entry(&entry.name).or_default().0 = Some(stat);
        }
    }
    for entry in remote {
        if let Some(stat) = comparable(entry) {
            names.entry(&entry.name).or_default().1 = Some(stat);
        }
    }
    let mut result = ListingComparison::default();
    for (name, (local, remote)) in names {
        let path = if dir.is_empty() {
            name.to_owned()
        } else {
            format!("{dir}/{name}")
        };
        let dir_on = |side: &Option<FileStat>| side.as_ref().map(|s| s.kind == FileKind::Dir);
        // Either side's kind decides; a name that is a folder on one side
        // and a file on the other is excluded if the rule matches either.
        let excluded = [dir_on(&local), dir_on(&remote)]
            .into_iter()
            .flatten()
            .any(|is_dir| exclude.excludes(&path, is_dir));
        if excluded {
            result.excluded += 1;
            continue;
        }
        let difference = match (&local, &remote) {
            (Some(_), None) => Difference::LocalOnly,
            (None, Some(_)) => Difference::RemoteOnly,
            (Some(l), Some(r)) if l.kind == FileKind::Dir && r.kind == FileKind::Dir => {
                result.folders.push(path);
                continue;
            }
            (Some(l), Some(r)) if l.kind != r.kind => Difference::Kind,
            (Some(l), Some(r)) => match compare(l, r) {
                Comparison::Same => Difference::Same,
                Comparison::Different if l.size != r.size => Difference::Size,
                Comparison::Different => Difference::Modified,
            },
            (None, None) => continue,
        };
        result.entries.push(FolderEntry {
            path,
            difference,
            local,
            remote,
        });
    }
    result
}

/// A file or folder's metadata; `None` for anything else.
fn comparable(entry: &FileEntry) -> Option<FileStat> {
    matches!(entry.kind, FileKind::File | FileKind::Dir).then(|| FileStat {
        kind: entry.kind,
        size: if entry.kind == FileKind::Dir {
            0
        } else {
            entry.size
        },
        modified: entry.modified,
        permissions: entry.permissions,
    })
}

/// Compares the local folder `local_root` with the remote folder
/// `remote_root`. `compared` hears how many entries have been compared so
/// far, after each folder. Returns `None` once `cancelled` fires (or its
/// sender is dropped) before the comparison is done.
pub async fn compare_folders(
    local: &dyn LocalFs,
    local_root: &Path,
    remote: &dyn RemoteFs,
    remote_root: &str,
    exclude: &ExcludeRules,
    mut cancelled: oneshot::Receiver<()>,
    compared: &(dyn Fn(u64) + Sync),
) -> FsResult<Option<FolderComparison>> {
    let walk = async {
        let (local_stat, remote_stat) =
            tokio::join!(local.stat(local_root), remote.stat(remote_root));
        if local_stat?.kind != FileKind::Dir {
            return Err(FsError::NotADirectory(local_root.display().to_string()));
        }
        if remote_stat?.kind != FileKind::Dir {
            return Err(FsError::NotADirectory(remote_root.to_owned()));
        }
        let mut result = FolderComparison::default();
        let mut folders = vec![String::new()];
        while let Some(dir) = folders.pop() {
            let local_dir = local_path(local_root, &dir);
            let remote_dir = remote_path(remote_root, &dir);
            let (local_entries, remote_entries) = tokio::join!(
                local_listing(local, &local_dir),
                remote_listing(remote, &remote_dir)
            );
            let step = compare_listings(&dir, &local_entries?, &remote_entries?, exclude);
            result.excluded += step.excluded;
            result.entries.extend(step.entries);
            folders.extend(step.folders.into_iter().rev());
            compared(result.entries.len() as u64);
        }
        result.entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(result)
    };
    tokio::select! {
        biased;
        _ = &mut cancelled => Ok(None),
        result = walk => result.map(Some),
    }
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

async fn local_listing(fs: &dyn LocalFs, dir: &Path) -> FsResult<Vec<FileEntry>> {
    let mut entries = fs.list_dir(dir).await?;
    for entry in &mut entries {
        if entry.kind == FileKind::Symlink && entry.link_target == Some(FileKind::File) {
            resolve(entry, fs.stat(&dir.join(&entry.name)).await?);
        }
    }
    Ok(entries)
}

async fn remote_listing(fs: &dyn RemoteFs, dir: &str) -> FsResult<Vec<FileEntry>> {
    let mut entries = fs.list_dir(dir).await?;
    for entry in &mut entries {
        if entry.kind == FileKind::Symlink && entry.link_target == Some(FileKind::File) {
            resolve(entry, fs.stat(&join(dir, &entry.name)).await?);
        }
    }
    Ok(entries)
}

/// Makes a symlink's entry the file it points to.
fn resolve(entry: &mut FileEntry, target: FileStat) {
    entry.kind = target.kind;
    entry.size = target.size;
    entry.modified = target.modified;
    entry.permissions = target.permissions;
    entry.link_target = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, size: u64, modified: u64) -> FileEntry {
        FileEntry {
            name: name.to_owned(),
            kind: FileKind::File,
            size,
            size_unknown: false,
            modified: Some(modified),
            permissions: Some(0o644),
            uid: None,
            gid: None,
            link_target: None,
        }
    }

    fn folder(name: &str) -> FileEntry {
        FileEntry {
            kind: FileKind::Dir,
            size: 4096,
            ..file(name, 0, 1)
        }
    }

    fn differences(step: &ListingComparison) -> Vec<(&str, Difference)> {
        step.entries
            .iter()
            .map(|entry| (entry.path.as_str(), entry.difference))
            .collect()
    }

    #[test]
    fn sorts_each_name_into_one_category() {
        let local = [
            file("both", 3, 10),
            file("bigger", 5, 10),
            file("older", 3, 9),
            file("mine", 1, 1),
            folder("kind"),
        ];
        let remote = [
            file("both", 3, 10),
            file("bigger", 4, 10),
            file("older", 3, 10),
            file("theirs", 1, 1),
            file("kind", 1, 1),
        ];
        let step = compare_listings("", &local, &remote, &ExcludeRules::default());
        assert_eq!(
            differences(&step),
            vec![
                ("bigger", Difference::Size),
                ("both", Difference::Same),
                ("kind", Difference::Kind),
                ("mine", Difference::LocalOnly),
                ("older", Difference::Modified),
                ("theirs", Difference::RemoteOnly),
            ]
        );
        assert!(step.folders.is_empty());
    }

    #[test]
    fn folders_on_both_sides_are_walked_and_get_no_entry() {
        let step = compare_listings(
            "src",
            &[folder("lib"), folder("only")],
            &[folder("lib")],
            &ExcludeRules::default(),
        );
        assert_eq!(step.folders, vec!["src/lib".to_owned()]);
        assert_eq!(
            differences(&step),
            vec![("src/only", Difference::LocalOnly)]
        );
        assert_eq!(step.entries[0].local.as_ref().unwrap().size, 0);
    }

    #[test]
    fn excluded_entries_are_left_out_and_counted() {
        let rules = ExcludeRules::new(&["node_modules", "*.log"]);
        let step = compare_listings(
            "",
            &[
                folder("node_modules"),
                file("a.log", 1, 1),
                file("keep", 1, 1),
            ],
            &[folder("node_modules"), file("b.log", 1, 1)],
            &rules,
        );
        assert_eq!(step.excluded, 3);
        assert!(step.folders.is_empty());
        assert_eq!(differences(&step), vec![("keep", Difference::LocalOnly)]);
    }

    #[test]
    fn links_to_folders_and_other_kinds_are_left_out() {
        let link = FileEntry {
            kind: FileKind::Symlink,
            link_target: Some(FileKind::Dir),
            ..file("link", 1, 1)
        };
        let socket = FileEntry {
            kind: FileKind::Other,
            ..file("socket", 0, 1)
        };
        let step = compare_listings("", &[link], &[socket], &ExcludeRules::default());
        assert!(step.entries.is_empty());
    }
}
