//! Folder comparison over in-memory local and remote file systems.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sshastra_core::files::{
    compare_folders, Difference, ExcludeRules, FileEntry, FileKind, FileReader, FileStat,
    FileWriter, FolderComparison, FsError, FsResult, LocalFs, RemoteFs,
};
use sshastra_core::ssh::BoxFuture;
use tokio::sync::{oneshot, Notify};

#[tokio::test]
async fn compares_both_trees_entry_by_entry() {
    let local = Tree::new();
    local.file("/l/same", 3, 10);
    local.file("/l/size", 5, 10);
    local.file("/l/time", 3, 9);
    local.file("/l/mine", 1, 1);
    local.dir("/l/src");
    local.file("/l/src/a.rs", 2, 2);
    local.dir("/l/new");
    local.file("/l/new/deep", 2, 2);
    local.link("/l/linked", "/elsewhere", Some(FileKind::File));
    local.file("/elsewhere", 7, 7);
    local.link("/l/loop", "/l", Some(FileKind::Dir));

    let remote = Tree::new();
    remote.file("/r/same", 3, 10);
    remote.file("/r/size", 4, 10);
    remote.file("/r/time", 3, 10);
    remote.file("/r/theirs", 1, 1);
    remote.dir("/r/src");
    remote.file("/r/src/a.rs", 2, 2);
    remote.file("/r/src/b.rs", 2, 2);
    remote.file("/r/linked", 7, 7);

    let result = run(&local, &remote, &ExcludeRules::default())
        .await
        .unwrap();
    assert_eq!(
        summary(&result),
        vec![
            ("linked".into(), Difference::Same),
            ("mine".into(), Difference::LocalOnly),
            ("new".into(), Difference::LocalOnly),
            ("same".into(), Difference::Same),
            ("size".into(), Difference::Size),
            ("src/a.rs".into(), Difference::Same),
            ("src/b.rs".into(), Difference::RemoteOnly),
            ("theirs".into(), Difference::RemoteOnly),
            ("time".into(), Difference::Modified),
        ]
    );
    let size = result.entries.iter().find(|e| e.path == "size").unwrap();
    assert_eq!(size.local.as_ref().unwrap().size, 5);
    assert_eq!(size.remote.as_ref().unwrap().size, 4);
    // A folder on one side only is not walked.
    assert!(!local.listed("/l/new"));
}

#[tokio::test]
async fn follows_the_exclude_rules_on_both_sides() {
    let local = Tree::new();
    local.dir("/l/node_modules");
    local.file("/l/node_modules/x", 1, 1);
    local.dir("/l/src");
    local.file("/l/src/debug.log", 1, 1);
    local.file("/l/src/main", 1, 1);
    let remote = Tree::new();
    remote.dir("/r/node_modules");
    remote.dir("/r/src");
    remote.file("/r/src/main", 1, 1);
    remote.file("/r/src/trace.log", 1, 1);

    let rules = ExcludeRules::new(&["node_modules", "*.log"]);
    let result = run(&local, &remote, &rules).await.unwrap();
    assert_eq!(
        summary(&result),
        vec![("src/main".into(), Difference::Same)]
    );
    assert_eq!(result.excluded, 3);
    assert!(!local.listed("/l/node_modules"));
    assert!(!remote.listed("/r/node_modules"));
}

#[tokio::test]
async fn a_folder_that_is_not_there_fails() {
    let local = Tree::new();
    local.dir("/l");
    let remote = Tree::new();
    remote.file("/r", 1, 1);
    let error = run(&local, &remote, &ExcludeRules::default())
        .await
        .unwrap_err();
    assert!(matches!(error, FsError::NotADirectory(path) if path == "/r"));
}

#[tokio::test]
async fn reports_progress_after_each_folder() {
    let local = Tree::new();
    local.dir("/l/a");
    local.file("/l/a/1", 1, 1);
    local.file("/l/2", 1, 1);
    let remote = Tree::new();
    remote.dir("/r/a");
    let seen = Mutex::new(Vec::new());
    let (_keep, cancelled) = oneshot::channel();
    compare_folders(
        local.as_ref(),
        Path::new("/l"),
        remote.as_ref(),
        "/r",
        &ExcludeRules::default(),
        cancelled,
        &|count| seen.lock().unwrap().push(count),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(*seen.lock().unwrap(), vec![1, 2]);
}

#[tokio::test]
async fn a_cancelled_comparison_stops_and_returns_nothing() {
    let local = Tree::new();
    local.dir("/l/a");
    let remote = Tree::new();
    remote.dir("/r/a");
    let gate = Arc::new(Notify::new());
    *remote.hold.lock().unwrap() = Some(("/r/a".into(), Arc::clone(&gate)));

    let rules = ExcludeRules::default();
    let (cancel, cancelled) = oneshot::channel();
    let comparison = compare_folders(
        local.as_ref(),
        Path::new("/l"),
        remote.as_ref(),
        "/r",
        &rules,
        cancelled,
        &|_| {},
    );
    let (result, ()) = tokio::join!(comparison, async {
        remote.reached.notified().await;
        drop(cancel);
    });
    assert_eq!(result.unwrap(), None);
}

async fn run(
    local: &Arc<Tree>,
    remote: &Arc<Tree>,
    rules: &ExcludeRules,
) -> FsResult<FolderComparison> {
    let (_keep, cancelled) = oneshot::channel();
    compare_folders(
        local.as_ref(),
        Path::new("/l"),
        remote.as_ref(),
        "/r",
        rules,
        cancelled,
        &|_| {},
    )
    .await
    .map(Option::unwrap)
}

fn summary(result: &FolderComparison) -> Vec<(String, Difference)> {
    result
        .entries
        .iter()
        .map(|entry| (entry.path.clone(), entry.difference))
        .collect()
}

// ---------------------------------------------------------------------------
// A tree of metadata, usable as either side. Contents are never read.

#[derive(Clone)]
enum Node {
    Dir,
    File {
        size: u64,
        modified: u64,
    },
    Link {
        target: String,
        kind: Option<FileKind>,
    },
}

#[derive(Default)]
struct Tree {
    nodes: Mutex<BTreeMap<String, Node>>,
    listed: Mutex<Vec<String>>,
    /// Listing this folder waits on the `Notify`, after notifying `reached`.
    hold: Mutex<Option<(String, Arc<Notify>)>>,
    reached: Notify,
}

impl Tree {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn insert(&self, path: &str, node: Node) {
        let mut nodes = self.nodes.lock().unwrap();
        let mut parent = Path::new(path).parent();
        while let Some(dir) = parent {
            nodes
                .entry(dir.to_str().unwrap().to_owned())
                .or_insert(Node::Dir);
            parent = dir.parent();
        }
        nodes.insert(path.to_owned(), node);
    }

    fn dir(&self, path: &str) {
        self.insert(path, Node::Dir);
    }

    fn file(&self, path: &str, size: u64, modified: u64) {
        self.insert(path, Node::File { size, modified });
    }

    fn link(&self, path: &str, target: &str, kind: Option<FileKind>) {
        self.insert(
            path,
            Node::Link {
                target: target.to_owned(),
                kind,
            },
        );
    }

    fn listed(&self, path: &str) -> bool {
        self.listed.lock().unwrap().iter().any(|p| p == path)
    }

    fn node(&self, path: &str) -> FsResult<Node> {
        self.nodes
            .lock()
            .unwrap()
            .get(path)
            .cloned()
            .ok_or_else(|| FsError::NotFound(path.to_owned()))
    }

    fn lstat_path(&self, path: &str) -> FsResult<FileStat> {
        Ok(stat_of(&self.node(path)?))
    }

    fn stat_path(&self, path: &str) -> FsResult<FileStat> {
        match self.node(path)? {
            Node::Link { target, .. } => self.stat_path(&target),
            node => Ok(stat_of(&node)),
        }
    }

    async fn list(&self, path: &str) -> FsResult<Vec<FileEntry>> {
        let hold = self.hold.lock().unwrap().clone();
        if let Some((held, gate)) = hold {
            if held == path {
                self.reached.notify_one();
                gate.notified().await;
            }
        }
        if !matches!(self.node(path)?, Node::Dir) {
            return Err(FsError::NotADirectory(path.to_owned()));
        }
        self.listed.lock().unwrap().push(path.to_owned());
        let prefix = if path == "/" {
            "/".to_owned()
        } else {
            format!("{path}/")
        };
        let nodes = self.nodes.lock().unwrap();
        Ok(nodes
            .iter()
            .filter_map(|(p, node)| {
                let name = p.strip_prefix(&prefix)?;
                (!name.is_empty() && !name.contains('/')).then(|| entry(name, node))
            })
            .collect())
    }
}

fn stat_of(node: &Node) -> FileStat {
    match node {
        Node::Dir => FileStat {
            kind: FileKind::Dir,
            size: 0,
            modified: Some(1),
            permissions: Some(0o755),
        },
        Node::File { size, modified } => FileStat {
            kind: FileKind::File,
            size: *size,
            modified: Some(*modified),
            permissions: Some(0o644),
        },
        Node::Link { .. } => FileStat {
            kind: FileKind::Symlink,
            size: 0,
            modified: Some(1),
            permissions: None,
        },
    }
}

fn entry(name: &str, node: &Node) -> FileEntry {
    let stat = stat_of(node);
    FileEntry {
        name: name.to_owned(),
        kind: stat.kind,
        size: stat.size,
        size_unknown: false,
        modified: stat.modified,
        permissions: stat.permissions,
        uid: None,
        gid: None,
        link_target: match node {
            Node::Link { kind, .. } => *kind,
            _ => None,
        },
    }
}

/// The fake's key for a local path: on Windows the walk joins with `\`, while
/// the trees here are written with `/`.
fn text(path: &Path) -> String {
    path.to_str().unwrap().replace('\\', "/")
}

fn unused<T>() -> BoxFuture<'static, FsResult<T>> {
    Box::pin(async { Err(FsError::Io("not used by folder comparison".into())) })
}

impl LocalFs for Tree {
    fn stat<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move { self.stat_path(&text(path)) })
    }
    fn lstat<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move { self.lstat_path(&text(path)) })
    }
    fn canonicalize<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<PathBuf>> {
        Box::pin(async move { Ok(path.to_path_buf()) })
    }
    fn list_dir<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move { self.list(&text(path)).await })
    }
    fn open_read_at<'a>(&'a self, _: &'a Path, _: u64) -> BoxFuture<'a, FsResult<FileReader>> {
        unused()
    }
    fn open_write_at<'a>(&'a self, _: &'a Path, _: u64) -> BoxFuture<'a, FsResult<FileWriter>> {
        unused()
    }
    fn create_write<'a>(&'a self, _: &'a Path) -> BoxFuture<'a, FsResult<FileWriter>> {
        unused()
    }
    fn create_new<'a>(&'a self, _: &'a Path, _: bool) -> BoxFuture<'a, FsResult<FileWriter>> {
        unused()
    }
    fn publish_transfer<'a>(
        &'a self,
        _: &'a Path,
        _: &'a Path,
        _: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn set_permissions<'a>(&'a self, _: &'a Path, _: u32) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn create_dir<'a>(&'a self, _: &'a Path) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn remove_file<'a>(&'a self, _: &'a Path) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
}

impl RemoteFs for Tree {
    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        Box::pin(async { Ok("/".to_owned()) })
    }
    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move { Ok(path.to_owned()) })
    }
    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move { self.list(path).await })
    }
    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move { self.stat_path(path) })
    }
    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move { self.lstat_path(path) })
    }
    fn create_dir<'a>(&'a self, _: &'a str) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn rename<'a>(&'a self, _: &'a str, _: &'a str) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn remove_file<'a>(&'a self, _: &'a str) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn remove_dir<'a>(&'a self, _: &'a str) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn set_permissions<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, FsResult<()>> {
        unused()
    }
    fn open_read_at<'a>(&'a self, _: &'a str, _: u64) -> BoxFuture<'a, FsResult<FileReader>> {
        unused()
    }
    fn open_write_at<'a>(&'a self, _: &'a str, _: u64) -> BoxFuture<'a, FsResult<FileWriter>> {
        unused()
    }
    fn create_write<'a>(&'a self, _: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        unused()
    }
    fn create_new<'a>(&'a self, _: &'a str, _: bool) -> BoxFuture<'a, FsResult<FileWriter>> {
        unused()
    }
}
