//! Auto-upload: a local folder whose changes are copied to a Host's folder
//! while it is on (one per File panel; the app starts and stops it).
//!
//! Watcher events ([`WatchEvent`], from [`watch_events`]) are gathered by a
//! [`Planner`] until the folder is quiet for the debounce, then become one
//! [`Plan`]:
//! - A created or changed file is uploaded; saves in a row are one upload.
//!   A new folder is uploaded with everything in it; a changed folder is
//!   not (its files report their own changes).
//! - A rename is a rename on the Host ([`RemoteFs::rename`], which never
//!   replaces). An entry created and renamed before the folder settled (an
//!   editor's save through a temporary file) is uploaded under its new
//!   name. A rename the Host refuses (the old name is not there, or the new
//!   one is) uploads the entry under its new name instead.
//! - A delete is never copied; the plan counts it.
//! - Entries the upload exclude patterns ([`ExcludeRules`]) match, or inside
//!   a folder they match, are left alone. A rename out of an excluded name
//!   is an upload; into one, a delete.
//!
//! Nothing that was in the folder before it started is uploaded.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tokio::sync::mpsc;
use tokio::time::Instant;

use super::TransferQueue;
use super::{join, ConflictAction, ExcludeRules, FileKind, FsError, FsResult, RemoteTransfer};
use crate::ssh::BoxFuture;

/// How long the folder must be quiet before its changes are uploaded.
pub const AUTO_UPLOAD_DEBOUNCE: Duration = Duration::from_millis(500);
/// Changes are uploaded at the latest this long after the first one, even
/// while more keep coming.
const MAX_WAIT_DEBOUNCES: u32 = 10;

/// One change in the watched folder; paths are relative, `/`-separated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchEvent {
    Created(String),
    Changed(String),
    Removed(String),
    Renamed {
        from: String,
        to: String,
    },
    /// The first half of a rename whose other half comes as [`Self::MovedHere`],
    /// or never (moved out of the folder).
    MovedAway(String),
    /// The second half of a rename, or an entry moved in from outside.
    MovedHere(String),
    /// The watched folder itself was removed or moved away.
    RootGone,
}

/// What a path in the watched folder is now (symlinks followed); `None`
/// when it is not there.
pub trait LocalKinds: Send + Sync {
    fn kind(&self, rel: &str) -> Option<FileKind>;
}

/// [`LocalKinds`] of a folder on this computer's disk.
pub struct DiskKinds(pub PathBuf);

impl LocalKinds for DiskKinds {
    fn kind(&self, rel: &str) -> Option<FileKind> {
        let meta = std::fs::metadata(local_path(&self.0, rel)).ok()?;
        Some(if meta.is_dir() {
            FileKind::Dir
        } else if meta.is_file() {
            FileKind::File
        } else {
            FileKind::Other
        })
    }
}

/// What one settled batch of changes does on the Host, in order: the
/// renames, then the uploads. Paths are relative.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Plan {
    pub renames: Vec<(String, String)>,
    pub uploads: Vec<String>,
    /// Deletes left on this computer only.
    pub skipped_deletes: u64,
}

impl Plan {
    pub fn is_empty(&self) -> bool {
        self.renames.is_empty() && self.uploads.is_empty() && self.skipped_deletes == 0
    }
}

/// Gathers [`WatchEvent`]s into a [`Plan`].
#[derive(Debug, Default)]
pub struct Planner {
    renames: Vec<(String, String)>,
    /// Entries to upload, and whether each was created (not only changed).
    uploads: BTreeMap<String, bool>,
    moved_away: Option<String>,
    skipped_deletes: u64,
}

impl Planner {
    pub fn push(&mut self, event: WatchEvent, rules: &ExcludeRules, kinds: &dyn LocalKinds) {
        match event {
            WatchEvent::Created(path) => self.upload(path, true, rules, kinds),
            WatchEvent::Changed(path) => self.upload(path, false, rules, kinds),
            WatchEvent::Removed(path) => self.remove(&path, rules),
            WatchEvent::Renamed { from, to } => self.rename(from, to, rules, kinds),
            WatchEvent::MovedAway(path) => {
                if let Some(earlier) = self.moved_away.replace(path) {
                    self.remove(&earlier, rules);
                }
            }
            WatchEvent::MovedHere(path) => match self.moved_away.take() {
                Some(from) => self.rename(from, path, rules, kinds),
                None => self.upload(path, true, rules, kinds),
            },
            WatchEvent::RootGone => {}
        }
    }

    pub fn is_empty(&self) -> bool {
        self.renames.is_empty()
            && self.uploads.is_empty()
            && self.moved_away.is_none()
            && self.skipped_deletes == 0
    }

    /// The plan for everything pushed so far; the planner starts over.
    pub fn take(&mut self, rules: &ExcludeRules, kinds: &dyn LocalKinds) -> Plan {
        if let Some(gone) = self.moved_away.take() {
            self.remove(&gone, rules);
        }
        let taken = std::mem::take(self);
        let mut folders = BTreeSet::new();
        let mut uploads = Vec::new();
        for (path, created) in taken.uploads {
            let dir = match kinds.kind(&path) {
                Some(FileKind::File) => false,
                Some(FileKind::Dir) if created => true,
                _ => continue,
            };
            if excluded(rules, &path, dir) || ancestors(&path).any(|a| folders.contains(a)) {
                continue;
            }
            if dir {
                folders.insert(path.clone());
            }
            uploads.push(path);
        }
        Plan {
            renames: taken.renames,
            uploads,
            skipped_deletes: taken.skipped_deletes,
        }
    }

    fn upload(
        &mut self,
        path: String,
        created: bool,
        rules: &ExcludeRules,
        kinds: &dyn LocalKinds,
    ) {
        let dir = kinds.kind(&path) == Some(FileKind::Dir);
        if path.is_empty() || excluded(rules, &path, dir) {
            return;
        }
        *self.uploads.entry(path).or_insert(false) |= created;
    }

    fn remove(&mut self, path: &str, rules: &ExcludeRules) {
        let pending = self.take_uploads(path);
        if let Some(at) = self.renames.iter().position(|(_, to)| to == path) {
            // Renamed, then deleted: what the Host has under the old name stays.
            self.renames.remove(at);
            return;
        }
        if pending.iter().any(|(rel, created)| rel == path && *created)
            || excluded(rules, path, false)
        {
            // Never on the Host, or never meant for it.
            return;
        }
        self.skipped_deletes += 1;
    }

    fn rename(&mut self, from: String, to: String, rules: &ExcludeRules, kinds: &dyn LocalKinds) {
        let dir = kinds.kind(&to) == Some(FileKind::Dir);
        match (excluded(rules, &from, dir), excluded(rules, &to, dir)) {
            (true, true) => return,
            (false, true) => return self.remove(&from, rules),
            (true, false) => return self.upload(to, true, rules, kinds),
            (false, false) => {}
        }
        let pending = self.take_uploads(&from);
        let mut created = false;
        for (rel, was_created) in pending {
            if rel == from {
                created = was_created;
                if was_created {
                    // Not on the Host yet: it goes up under its new name.
                    self.uploads.insert(to.clone(), true);
                    continue;
                }
            }
            let moved = format!("{to}{}", &rel[from.len()..]);
            self.uploads.insert(moved, was_created);
        }
        if created {
            return;
        }
        match self
            .renames
            .iter()
            .position(|(_, earlier)| *earlier == from)
        {
            Some(at) if self.renames[at].0 == to => {
                self.renames.remove(at);
            }
            Some(at) => self.renames[at].1 = to,
            None => self.renames.push((from, to)),
        }
    }

    /// Removes and returns the pending uploads of `path` and everything in it.
    fn take_uploads(&mut self, path: &str) -> Vec<(String, bool)> {
        let inside: Vec<String> = self
            .uploads
            .keys()
            .filter(|rel| is_within(rel, path))
            .cloned()
            .collect();
        inside
            .into_iter()
            .filter_map(|rel| self.uploads.remove(&rel).map(|created| (rel, created)))
            .collect()
    }
}

/// `rel` is `path` or inside it.
fn is_within(rel: &str, path: &str) -> bool {
    rel == path || (rel.starts_with(path) && rel.as_bytes().get(path.len()) == Some(&b'/'))
}

/// The folders holding `rel`, outermost first.
fn ancestors(rel: &str) -> impl Iterator<Item = &str> {
    rel.match_indices('/').map(move |(at, _)| &rel[..at])
}

/// Whether `rel` or a folder holding it matches the exclude patterns.
fn excluded(rules: &ExcludeRules, rel: &str, dir: bool) -> bool {
    rules.excludes(rel, dir) || ancestors(rel).any(|folder| rules.excludes(folder, true))
}

/// The [`WatchEvent`]s of one `notify` event under `root` (the canonical
/// watched folder). `exists` tells which half of a rename reported alone
/// (`RenameMode::Any`) is which.
pub fn watch_events(
    root: &Path,
    event: &notify::Event,
    exists: impl Fn(&Path) -> bool,
) -> Vec<WatchEvent> {
    let rel = |path: &Path| relative(root, path);
    let each = |make: fn(String) -> WatchEvent| -> Vec<WatchEvent> {
        event
            .paths
            .iter()
            .filter_map(|path| rel(path))
            .map(|rel| {
                if rel.is_empty() {
                    WatchEvent::RootGone
                } else {
                    make(rel)
                }
            })
            .collect()
    };
    match event.kind {
        EventKind::Create(_) => each(WatchEvent::Created)
            .into_iter()
            .filter(|e| *e != WatchEvent::RootGone)
            .collect(),
        EventKind::Remove(_) => each(WatchEvent::Removed),
        EventKind::Modify(ModifyKind::Name(mode)) => match (mode, event.paths.as_slice()) {
            (RenameMode::Both, [from, to]) => match (rel(from), rel(to)) {
                (Some(from), _) if from.is_empty() => vec![WatchEvent::RootGone],
                (Some(from), Some(to)) => vec![WatchEvent::Renamed { from, to }],
                (Some(from), None) => vec![WatchEvent::Removed(from)],
                (None, Some(to)) => vec![WatchEvent::Created(to)],
                (None, None) => Vec::new(),
            },
            (RenameMode::From, _) => each(WatchEvent::MovedAway),
            (RenameMode::To, _) => each(WatchEvent::MovedHere)
                .into_iter()
                .filter(|e| *e != WatchEvent::RootGone)
                .collect(),
            _ => event
                .paths
                .iter()
                .filter_map(|path| {
                    let rel = rel(path)?;
                    Some(match (rel.is_empty(), exists(path)) {
                        (true, true) => return None,
                        (true, false) => WatchEvent::RootGone,
                        (false, true) => WatchEvent::MovedHere(rel),
                        (false, false) => WatchEvent::MovedAway(rel),
                    })
                })
                .collect(),
        },
        EventKind::Modify(_) => each(WatchEvent::Changed)
            .into_iter()
            .filter(|e| *e != WatchEvent::RootGone)
            .collect(),
        _ => Vec::new(),
    }
}

/// `path` relative to `root`, `/`-separated (`""` for the root); `None`
/// outside it.
fn relative(root: &Path, path: &Path) -> Option<String> {
    let rest = path.strip_prefix(root).ok()?;
    let parts: Option<Vec<&str>> = rest.components().map(|c| c.as_os_str().to_str()).collect();
    Some(parts?.join("/"))
}

fn local_path(root: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .filter(|part| !part.is_empty())
        .fold(root.to_path_buf(), |path, part| path.join(part))
}

/// Where an auto-upload's changes go.
pub trait AutoUploadTarget: Send + Sync {
    /// The exclude patterns, read for each batch so a change applies.
    fn exclude(&self) -> ExcludeRules;
    /// Renames relative `from` to `to` on the Host; never replaces.
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>>;
    /// Uploads the relative `paths` (files, or new folders with what they
    /// hold) as one batch, replacing what the Host has.
    fn upload<'a>(&'a self, paths: &'a [String]) -> BoxFuture<'a, FsResult<()>>;
}

/// Why an auto-upload stopped by itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AutoUploadStop {
    /// The Host's Connection is gone.
    ConnectionLost,
    /// The local folder was removed or moved.
    FolderGone,
    /// The folder can no longer be watched.
    WatchFailed,
}

/// An auto-upload's counts, sent after each batch and when it stops.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoUploadReport {
    /// Entries queued for upload.
    pub uploaded: u64,
    /// Renames done on the Host.
    pub renamed: u64,
    /// Deletes not copied to the Host.
    pub skipped_deletes: u64,
    /// Why the last batch did not go through, if it did not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<AutoUploadStop>,
}

/// Gathers `events` into batches (quiet for `debounce`, or at most ten of
/// them after the first change) and applies each to `target`, reporting the
/// counts after every batch. Returns when the events end, the folder is
/// gone, the Connection is lost, or `report` returns false (no one listens).
pub async fn run_auto_upload(
    mut events: mpsc::UnboundedReceiver<WatchEvent>,
    debounce: Duration,
    kinds: Arc<dyn LocalKinds>,
    target: Arc<dyn AutoUploadTarget>,
    mut report: impl FnMut(&AutoUploadReport) -> bool + Send,
) {
    let mut counts = AutoUploadReport::default();
    let mut planner = Planner::default();
    while let Some(first) = events.recv().await {
        let rules = target.exclude();
        let mut gone = first == WatchEvent::RootGone;
        planner.push(first, &rules, kinds.as_ref());
        let deadline = Instant::now() + debounce * MAX_WAIT_DEBOUNCES;
        while !gone {
            let wait = debounce.min(deadline.saturating_duration_since(Instant::now()));
            match tokio::time::timeout(wait, events.recv()).await {
                Ok(Some(event)) => {
                    gone = event == WatchEvent::RootGone;
                    planner.push(event, &rules, kinds.as_ref());
                }
                Ok(None) => return,
                Err(_) => break,
            }
        }
        if gone {
            counts.stopped = Some(AutoUploadStop::FolderGone);
            report(&counts);
            return;
        }
        let plan = planner.take(&rules, kinds.as_ref());
        if plan.is_empty() {
            continue;
        }
        let stopped = apply(&plan, kinds.as_ref(), target.as_ref(), &mut counts).await;
        counts.stopped = stopped;
        if !report(&counts) || stopped.is_some() {
            return;
        }
    }
}

async fn apply(
    plan: &Plan,
    kinds: &dyn LocalKinds,
    target: &dyn AutoUploadTarget,
    counts: &mut AutoUploadReport,
) -> Option<AutoUploadStop> {
    counts.failure = None;
    counts.skipped_deletes += plan.skipped_deletes;
    let mut uploads = plan.uploads.clone();
    for (from, to) in &plan.renames {
        match target.rename(from, to).await {
            Ok(()) => counts.renamed += 1,
            Err(FsError::NotConnected) => return Some(AutoUploadStop::ConnectionLost),
            Err(_) => {
                // The Host does not have the old name, or has the new one:
                // copy the entry as it is now instead.
                let covered = uploads.iter().any(|up| is_within(to, up));
                if !covered && kinds.kind(to).is_some() {
                    uploads.push(to.clone());
                }
            }
        }
    }
    if uploads.is_empty() {
        return None;
    }
    match target.upload(&uploads).await {
        Ok(()) => counts.uploaded += uploads.len() as u64,
        Err(FsError::NotConnected) => return Some(AutoUploadStop::ConnectionLost),
        Err(error) => counts.failure = Some(error.to_string()),
    }
    None
}

/// [`AutoUploadTarget`] over a Host's live session and the app's
/// [`TransferQueue`]: renames on the session, uploads as one batch whose
/// conflicts are settled by replacing (that is what an upload of a change
/// is for). Missing folders on the Host are created first.
pub struct QueueTarget {
    pub queue: TransferQueue,
    pub remote: RemoteTransfer,
    pub local_root: PathBuf,
    pub remote_root: String,
}

impl QueueTarget {
    fn remote_path(&self, rel: &str) -> String {
        if rel.is_empty() {
            self.remote_root.clone()
        } else {
            join(&self.remote_root, rel)
        }
    }

    async fn make_parents(&self, fs: &dyn super::RemoteFs, rel: &str) -> FsResult<()> {
        for folder in ancestors(rel) {
            match fs.create_dir(&self.remote_path(folder)).await {
                Ok(()) | Err(FsError::AlreadyExists(_)) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

impl AutoUploadTarget for QueueTarget {
    fn exclude(&self) -> ExcludeRules {
        self.queue.upload_exclude()
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let fs = (self.remote.open)().await?;
            self.make_parents(fs.as_ref(), to).await?;
            fs.rename(&self.remote_path(from), &self.remote_path(to))
                .await
        })
    }

    fn upload<'a>(&'a self, paths: &'a [String]) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let fs = (self.remote.open)().await?;
            for path in paths {
                self.make_parents(fs.as_ref(), path).await?;
            }
            let batch = self.queue.batch_answering(ConflictAction::Overwrite);
            for path in paths {
                let parent = path.rsplit_once('/').map_or("", |(dir, _)| dir);
                batch.upload_to(
                    self.remote.clone(),
                    local_path(&self.local_root, path),
                    self.remote_path(parent),
                );
            }
            Ok(())
        })
    }
}

/// A running auto-upload; dropping it stops watching.
pub struct AutoUpload {
    _watcher: RecommendedWatcher,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for AutoUpload {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl AutoUpload {
    /// Watches the local folder `root` and applies its changes to `target`
    /// ([`run_auto_upload`]) on the current Tokio runtime.
    pub fn start(
        root: &Path,
        debounce: Duration,
        target: Arc<dyn AutoUploadTarget>,
        report: impl FnMut(&AutoUploadReport) -> bool + Send + 'static,
    ) -> FsResult<Self> {
        let root = std::fs::canonicalize(root).map_err(|e| FsError::Io(e.to_string()))?;
        if !root.is_dir() {
            return Err(FsError::NotADirectory(root.display().to_string()));
        }
        let (sender, events) = mpsc::unbounded_channel();
        let watched = root.clone();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                let found = match event {
                    Ok(event) => watch_events(&watched, &event, Path::exists),
                    // The watcher lost track: nothing it says can be trusted.
                    Err(_) => vec![WatchEvent::RootGone],
                };
                for event in found {
                    let _ = sender.send(event);
                }
            })
            .map_err(|e| FsError::Io(e.to_string()))?;
        watcher
            .watch(&root, RecursiveMode::Recursive)
            .map_err(|e| FsError::Io(e.to_string()))?;
        let kinds = Arc::new(DiskKinds(root));
        let task = tokio::spawn(run_auto_upload(events, debounce, kinds, target, report));
        Ok(Self {
            _watcher: watcher,
            task,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    /// A fake folder: path → kind.
    #[derive(Default)]
    struct Folder(Mutex<HashMap<String, FileKind>>);

    impl Folder {
        fn with(entries: &[(&str, FileKind)]) -> Arc<Self> {
            let folder = Self::default();
            for (path, kind) in entries {
                folder.0.lock().unwrap().insert((*path).to_owned(), *kind);
            }
            Arc::new(folder)
        }
    }

    impl LocalKinds for Folder {
        fn kind(&self, rel: &str) -> Option<FileKind> {
            self.0.lock().unwrap().get(rel).copied()
        }
    }

    use FileKind::{Dir, File};
    use WatchEvent::*;

    fn s(text: &str) -> String {
        text.to_owned()
    }

    fn plan(events: Vec<WatchEvent>, folder: &Folder, rules: &ExcludeRules) -> Plan {
        let mut planner = Planner::default();
        for event in events {
            planner.push(event, rules, folder);
        }
        planner.take(rules, folder)
    }

    fn none() -> ExcludeRules {
        ExcludeRules::default()
    }

    #[test]
    fn a_changed_or_new_file_is_uploaded_once_however_often_it_was_saved() {
        let folder = Folder::with(&[("a.txt", File), ("new.txt", File)]);
        let result = plan(
            vec![
                Changed(s("a.txt")),
                Changed(s("a.txt")),
                Created(s("new.txt")),
                Changed(s("new.txt")),
                Changed(s("a.txt")),
            ],
            &folder,
            &none(),
        );
        assert_eq!(result.uploads, vec![s("a.txt"), s("new.txt")]);
        assert!(result.renames.is_empty());
    }

    #[test]
    fn a_rename_is_a_rename_on_the_host() {
        let folder = Folder::with(&[("b.txt", File)]);
        let result = plan(
            vec![Renamed {
                from: s("a.txt"),
                to: s("b.txt"),
            }],
            &folder,
            &none(),
        );
        assert_eq!(result.renames, vec![(s("a.txt"), s("b.txt"))]);
        assert!(result.uploads.is_empty());
    }

    #[test]
    fn rename_halves_reported_apart_are_paired() {
        let folder = Folder::with(&[("b", Dir)]);
        let result = plan(vec![MovedAway(s("a")), MovedHere(s("b"))], &folder, &none());
        assert_eq!(result.renames, vec![(s("a"), s("b"))]);
    }

    #[test]
    fn renames_in_a_row_become_one_and_a_rename_back_none() {
        let folder = Folder::with(&[("c", File), ("x", File)]);
        let result = plan(
            vec![
                Renamed {
                    from: s("a"),
                    to: s("b"),
                },
                Renamed {
                    from: s("b"),
                    to: s("c"),
                },
                Renamed {
                    from: s("x"),
                    to: s("y"),
                },
                Renamed {
                    from: s("y"),
                    to: s("x"),
                },
            ],
            &folder,
            &none(),
        );
        assert_eq!(result.renames, vec![(s("a"), s("c"))]);
    }

    #[test]
    fn a_delete_is_not_copied_but_counted() {
        let folder = Folder::with(&[]);
        let result = plan(
            vec![Removed(s("old.txt")), MovedAway(s("moved-out"))],
            &folder,
            &none(),
        );
        assert!(result.uploads.is_empty() && result.renames.is_empty());
        assert_eq!(result.skipped_deletes, 2);
    }

    #[test]
    fn a_save_through_a_temporary_file_uploads_the_saved_file() {
        let folder = Folder::with(&[("doc.txt", File)]);
        let result = plan(
            vec![
                Created(s(".doc.txt.tmp")),
                Changed(s(".doc.txt.tmp")),
                Renamed {
                    from: s(".doc.txt.tmp"),
                    to: s("doc.txt"),
                },
            ],
            &folder,
            &none(),
        );
        assert_eq!(result.uploads, vec![s("doc.txt")]);
        assert!(result.renames.is_empty());
    }

    #[test]
    fn a_save_that_moves_the_old_file_aside_and_deletes_it_uploads_the_file() {
        let folder = Folder::with(&[("doc.txt", File)]);
        let result = plan(
            vec![
                Renamed {
                    from: s("doc.txt"),
                    to: s("doc.txt~"),
                },
                Created(s("doc.txt")),
                Changed(s("doc.txt")),
                Removed(s("doc.txt~")),
            ],
            &folder,
            &none(),
        );
        assert_eq!(result.uploads, vec![s("doc.txt")]);
        assert!(result.renames.is_empty());
        assert_eq!(result.skipped_deletes, 0);
    }

    #[test]
    fn a_file_created_and_deleted_before_settling_leaves_nothing() {
        let folder = Folder::with(&[]);
        let result = plan(vec![Created(s("t")), Removed(s("t"))], &folder, &none());
        assert!(result.is_empty());
    }

    #[test]
    fn a_new_folder_is_uploaded_whole_and_a_changed_folder_not() {
        let folder = Folder::with(&[
            ("new", Dir),
            ("new/a", File),
            ("new/deep/b", File),
            ("old", Dir),
        ]);
        let result = plan(
            vec![
                Created(s("new")),
                Created(s("new/a")),
                Changed(s("new/deep/b")),
                Changed(s("old")),
            ],
            &folder,
            &none(),
        );
        assert_eq!(result.uploads, vec![s("new")]);
    }

    #[test]
    fn excluded_entries_and_everything_in_excluded_folders_are_left_alone() {
        let rules = ExcludeRules::new(&["node_modules", "*.log", "build/"]);
        let folder = Folder::with(&[
            ("node_modules/x/index.js", File),
            ("app.log", File),
            ("build", Dir),
            ("build/out.o", File),
            ("src/main.rs", File),
            ("kept.log.txt", File),
        ]);
        let result = plan(
            vec![
                Changed(s("node_modules/x/index.js")),
                Created(s("app.log")),
                Created(s("build")),
                Changed(s("build/out.o")),
                Changed(s("src/main.rs")),
                Created(s("kept.log.txt")),
                Removed(s("gone.log")),
            ],
            &folder,
            &rules,
        );
        assert_eq!(result.uploads, vec![s("kept.log.txt"), s("src/main.rs")]);
        assert_eq!(result.skipped_deletes, 0);
    }

    #[test]
    fn a_rename_out_of_an_excluded_name_uploads_and_into_one_deletes() {
        let rules = ExcludeRules::new(&["*.tmp"]);
        let folder = Folder::with(&[("a.txt", File), ("b.tmp", File)]);
        let result = plan(
            vec![
                Renamed {
                    from: s("a.tmp"),
                    to: s("a.txt"),
                },
                Renamed {
                    from: s("b.txt"),
                    to: s("b.tmp"),
                },
            ],
            &folder,
            &rules,
        );
        assert_eq!(result.uploads, vec![s("a.txt")]);
        assert!(result.renames.is_empty());
        assert_eq!(result.skipped_deletes, 1);
    }

    #[test]
    fn a_changed_file_renamed_is_renamed_then_uploaded_under_its_new_name() {
        let folder = Folder::with(&[("dir2", Dir), ("dir2/f", File)]);
        let result = plan(
            vec![
                Changed(s("dir/f")),
                Renamed {
                    from: s("dir"),
                    to: s("dir2"),
                },
            ],
            &folder,
            &none(),
        );
        assert_eq!(result.renames, vec![(s("dir"), s("dir2"))]);
        assert_eq!(result.uploads, vec![s("dir2/f")]);
    }

    fn event(kind: EventKind, paths: &[&str]) -> notify::Event {
        let mut event = notify::Event::new(kind);
        for path in paths {
            event = event.add_path(PathBuf::from(path));
        }
        event
    }

    #[test]
    fn watcher_events_become_changes_relative_to_the_folder() {
        use notify::event::{CreateKind, DataChange, RemoveKind};
        let root = Path::new("/w");
        let no = |_: &Path| false;
        assert_eq!(
            watch_events(
                root,
                &event(EventKind::Create(CreateKind::File), &["/w/a/b.txt"]),
                no
            ),
            vec![Created(s("a/b.txt"))]
        );
        assert_eq!(
            watch_events(
                root,
                &event(
                    EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                    &["/w/a"]
                ),
                no
            ),
            vec![Changed(s("a"))]
        );
        assert_eq!(
            watch_events(
                root,
                &event(EventKind::Remove(RemoveKind::File), &["/w/a"]),
                no
            ),
            vec![Removed(s("a"))]
        );
        assert_eq!(
            watch_events(
                root,
                &event(EventKind::Remove(RemoveKind::Folder), &["/w"]),
                no
            ),
            vec![RootGone]
        );
        assert_eq!(
            watch_events(
                root,
                &event(EventKind::Access(notify::event::AccessKind::Any), &["/w/a"]),
                no
            ),
            vec![]
        );
        let renamed = EventKind::Modify(ModifyKind::Name(RenameMode::Both));
        assert_eq!(
            watch_events(root, &event(renamed, &["/w/a", "/w/b"]), no),
            vec![Renamed {
                from: s("a"),
                to: s("b")
            }]
        );
        assert_eq!(
            watch_events(root, &event(renamed, &["/w/a", "/elsewhere/a"]), no),
            vec![Removed(s("a"))]
        );
        assert_eq!(
            watch_events(root, &event(renamed, &["/elsewhere/a", "/w/a"]), no),
            vec![Created(s("a"))]
        );
        let any = EventKind::Modify(ModifyKind::Name(RenameMode::Any));
        let only_b = |path: &Path| path == Path::new("/w/b");
        assert_eq!(
            watch_events(root, &event(any, &["/w/a"]), only_b),
            vec![MovedAway(s("a"))]
        );
        assert_eq!(
            watch_events(root, &event(any, &["/w/b"]), only_b),
            vec![MovedHere(s("b"))]
        );
        assert_eq!(watch_events(root, &event(any, &["/w"]), no), vec![RootGone]);
    }

    /// A fake Host: records what it is asked; renames of names in
    /// `refused` fail, and everything fails once `offline`.
    #[derive(Default)]
    struct Host {
        calls: Mutex<Vec<String>>,
        refused: Vec<String>,
        offline: std::sync::atomic::AtomicBool,
        rules: ExcludeRules,
    }

    impl Host {
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
        fn online(&self) -> FsResult<()> {
            if self.offline.load(std::sync::atomic::Ordering::Relaxed) {
                Err(FsError::NotConnected)
            } else {
                Ok(())
            }
        }
    }

    impl AutoUploadTarget for Host {
        fn exclude(&self) -> ExcludeRules {
            self.rules.clone()
        }
        fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
            Box::pin(async move {
                self.online()?;
                self.calls
                    .lock()
                    .unwrap()
                    .push(format!("rename {from} {to}"));
                if self.refused.iter().any(|r| r == from) {
                    return Err(FsError::NotFound(from.to_owned()));
                }
                Ok(())
            })
        }
        fn upload<'a>(&'a self, paths: &'a [String]) -> BoxFuture<'a, FsResult<()>> {
            Box::pin(async move {
                self.online()?;
                self.calls
                    .lock()
                    .unwrap()
                    .push(format!("upload {}", paths.join(" ")));
                Ok(())
            })
        }
    }

    struct Run {
        events: mpsc::UnboundedSender<WatchEvent>,
        reports: Arc<Mutex<Vec<AutoUploadReport>>>,
        task: tokio::task::JoinHandle<()>,
    }

    fn start(folder: Arc<Folder>, host: Arc<Host>) -> Run {
        let (events, receiver) = mpsc::unbounded_channel();
        let reports = Arc::new(Mutex::new(Vec::new()));
        let heard = Arc::clone(&reports);
        let task = tokio::spawn(run_auto_upload(
            receiver,
            Duration::from_millis(500),
            folder,
            host,
            move |report| {
                heard.lock().unwrap().push(report.clone());
                true
            },
        ));
        Run {
            events,
            reports,
            task,
        }
    }

    async fn advance(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn saves_in_a_row_are_one_upload_once_the_folder_is_quiet() {
        let host = Arc::new(Host::default());
        let run = start(Folder::with(&[("a", File)]), Arc::clone(&host));
        for _ in 0..5 {
            run.events.send(Changed(s("a"))).unwrap();
            advance(300).await;
        }
        assert!(host.calls().is_empty(), "still saving");
        advance(600).await;
        assert_eq!(host.calls(), vec![s("upload a")]);
        run.events.send(Changed(s("a"))).unwrap();
        advance(600).await;
        assert_eq!(host.calls(), vec![s("upload a"), s("upload a")]);
        let last = run.reports.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.uploaded, 2);
    }

    #[tokio::test(start_paused = true)]
    async fn changes_that_never_pause_are_still_uploaded_in_time() {
        let host = Arc::new(Host::default());
        let run = start(Folder::with(&[("a", File)]), Arc::clone(&host));
        for _ in 0..30 {
            run.events.send(Changed(s("a"))).unwrap();
            advance(200).await;
        }
        assert!(!host.calls().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_rename_the_host_refuses_uploads_the_entry_under_its_new_name() {
        let host = Arc::new(Host {
            refused: vec![s("a")],
            ..Host::default()
        });
        let run = start(Folder::with(&[("b", File), ("d", File)]), Arc::clone(&host));
        run.events
            .send(Renamed {
                from: s("a"),
                to: s("b"),
            })
            .unwrap();
        run.events
            .send(Renamed {
                from: s("c"),
                to: s("d"),
            })
            .unwrap();
        advance(600).await;
        assert_eq!(
            host.calls(),
            vec![s("rename a b"), s("rename c d"), s("upload b")]
        );
        let last = run.reports.lock().unwrap().last().cloned().unwrap();
        assert_eq!((last.renamed, last.uploaded), (1, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_connection_stops_it_for_good() {
        let host = Arc::new(Host::default());
        host.offline
            .store(true, std::sync::atomic::Ordering::Relaxed);
        let run = start(Folder::with(&[("a", File)]), Arc::clone(&host));
        run.events.send(Changed(s("a"))).unwrap();
        advance(600).await;
        let last = run.reports.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.stopped, Some(AutoUploadStop::ConnectionLost));
        host.offline
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let _ = run.events.send(Changed(s("a")));
        advance(600).await;
        assert!(host.calls().is_empty(), "never resumes by itself");
        assert!(run.task.is_finished());
    }

    #[tokio::test(start_paused = true)]
    async fn removing_the_folder_stops_it() {
        let host = Arc::new(Host::default());
        let run = start(Folder::with(&[]), Arc::clone(&host));
        run.events.send(RootGone).unwrap();
        advance(10).await;
        let last = run.reports.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.stopped, Some(AutoUploadStop::FolderGone));
        assert!(run.task.is_finished());
    }

    #[tokio::test(start_paused = true)]
    async fn the_hosts_exclude_patterns_apply() {
        let host = Arc::new(Host {
            rules: ExcludeRules::new(&[".git"]),
            ..Host::default()
        });
        let run = start(
            Folder::with(&[(".git/index", File), ("a", File)]),
            Arc::clone(&host),
        );
        run.events.send(Changed(s(".git/index"))).unwrap();
        advance(600).await;
        assert!(host.calls().is_empty());
        run.events.send(Changed(s("a"))).unwrap();
        advance(600).await;
        assert_eq!(host.calls(), vec![s("upload a")]);
    }
}
