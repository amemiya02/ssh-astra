//! Packed folder transfers against a real OpenSSH server in Docker: a folder
//! moved as one `tar` stream ends up exactly as the file-by-file copy of
//! the same folder, in both directions, with the source's times and
//! permissions kept or not. Skipped when Docker is unavailable.
//! Unix only: both tests compare Unix permissions.
#![cfg(unix)]

mod support;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sshastra_core::files::{
    ConflictAnswer, DiskFs, FileEntry, FileKind, FileReader, FileStat, FileWriter, FsCapabilities,
    FsResult, KeptMetadata, OpenRemote, PackedKeep, PackedRead, PackedWrite, RemoteFs, Transfer,
    TransferId, TransferQueue, TransferState,
};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter, Secret,
};
use support::{Service, Sshd};

struct Trusting(&'static str);

impl Prompter for Trusting {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::SaveAndTrust })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async move { Some(Secret::new(self.0)) })
    }
}

async fn sftp(sshd: &Sshd, dir: &Path) -> Arc<dyn RemoteFs> {
    let manager = ConnectionManager::new(KnownHosts::new(dir.join("known_hosts")));
    let host = Host {
        id: HostId::from("packed".to_owned()),
        name: "packed".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: sshd.host.clone(),
        port: sshd.port,
        user: sshd.user.into(),
        auth: HostAuth::Password,
        jump_host: None,
        group_id: None,
        terminal_scheme: None,
        identities_only: false,
        forward_agent: false,
        forward_x11: false,
        allow_legacy_algorithms: false,
        open_on_startup: false,
        agent_access: Default::default(),
        proxy: Default::default(),
        keepalive_seconds: None,
        post_login_commands: Vec::new(),
        terminal_charset: None,
        terminal_backspace: None,
        default_directory: None,
        forwards: Vec::new(),
        bookmarks: Vec::new(),
        open_ssh_source: None,
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    };
    let connection = manager
        .connect(&host, Arc::new(Trusting(sshd.password)))
        .await
        .unwrap();
    Arc::new(connection.open_sftp().await.unwrap())
}

/// The Host's file system, counting the file-by-file requests a packed
/// transfer should not need.
struct Counting {
    inner: Arc<dyn RemoteFs>,
    file_reads: AtomicUsize,
    file_creates: AtomicUsize,
}

impl Counting {
    fn opener(self: &Arc<Self>) -> OpenRemote {
        let fs = self.clone();
        Arc::new(move || {
            let fs: Arc<dyn RemoteFs> = fs.clone();
            Box::pin(async move { Ok(fs) })
        })
    }
}

impl RemoteFs for Counting {
    fn capabilities(&self) -> FsCapabilities {
        self.inner.capabilities()
    }
    fn transfer_namespace(&self) -> Option<&str> {
        self.inner.transfer_namespace()
    }
    fn open_handle_limit(&self) -> BoxFuture<'_, Option<usize>> {
        self.inner.open_handle_limit()
    }
    fn packed_available(&self) -> BoxFuture<'_, bool> {
        self.inner.packed_available()
    }
    fn read_packed<'a>(
        &'a self,
        root: &'a str,
        members: &'a [String],
    ) -> BoxFuture<'a, FsResult<PackedRead>> {
        self.inner.read_packed(root, members)
    }
    fn write_packed<'a>(
        &'a self,
        base: &'a str,
        roots: &'a [String],
        keep: PackedKeep,
    ) -> BoxFuture<'a, FsResult<PackedWrite>> {
        self.inner.write_packed(base, roots, keep)
    }
    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        self.inner.home()
    }
    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        self.inner.canonicalize(path)
    }
    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        self.inner.list_dir(path)
    }
    fn list_dir_no_follow<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        self.inner.list_dir_no_follow(path)
    }
    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.inner.stat(path)
    }
    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.inner.lstat(path)
    }
    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.inner.create_dir(path)
    }
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.inner.rename(from, to)
    }
    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.inner.remove_file(path)
    }
    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.inner.remove_dir(path)
    }
    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        self.inner.set_permissions(path, mode)
    }
    fn set_metadata<'a>(
        &'a self,
        path: &'a str,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.inner.set_metadata(path, change)
    }
    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        self.file_reads.fetch_add(1, Ordering::SeqCst);
        self.inner.open_read_at(path, offset)
    }
    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.inner.open_write_at(path, offset)
    }
    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.inner.create_write(path)
    }
    fn create_new<'a>(
        &'a self,
        path: &'a str,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.file_creates.fetch_add(1, Ordering::SeqCst);
        self.inner.create_new(path, private)
    }
    fn publish_transfer<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.inner.publish_transfer(from, to, overwrite)
    }
    fn publish_atomic<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
        authorized: &'a (dyn Fn() -> bool + Sync),
    ) -> BoxFuture<'a, FsResult<bool>> {
        self.inner.publish_atomic(from, to, overwrite, authorized)
    }
}

/// Names a packed archive must carry through unchanged.
const AWKWARD: [&str; 5] = [
    "with space.txt",
    "-starts-with-dash",
    "ünïcödé.txt",
    "line\nbreak.txt",
    // Longer than a tar header's 100-byte name field.
    "a-name-longer-than-the-hundred-bytes-a-plain-tar-header-holds-so-it-needs-a-long-name-entry-of-its-own.txt",
];

/// A local folder with nested and empty folders, awkward names, a file
/// bigger than one copy chunk, files of several modes and old times, and
/// symlinks to a file, to a folder and to nothing.
#[cfg(unix)]
fn local_project(root: &Path) -> PathBuf {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let project = root.join("project");
    std::fs::create_dir_all(project.join("src/deep")).unwrap();
    std::fs::create_dir_all(project.join("empty/nested/empty")).unwrap();
    for i in 0..60 {
        let dir = match i % 3 {
            0 => project.clone(),
            1 => project.join("src"),
            _ => project.join("src/deep"),
        };
        std::fs::write(
            dir.join(format!("f{i:02}.txt")),
            format!("file {i}\n").repeat(i),
        )
        .unwrap();
    }
    for name in AWKWARD {
        std::fs::write(project.join(name), name.repeat(3)).unwrap();
    }
    let big: Vec<u8> = (0..700_000u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(project.join("src/big.bin"), big).unwrap();
    std::fs::write(project.join("empty.txt"), "").unwrap();
    std::fs::write(project.join("run.sh"), "#!/bin/sh\n").unwrap();
    for (i, file) in tree_files(&project).iter().enumerate() {
        let mode = [0o644, 0o640, 0o600, 0o664][i % 4];
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(mode)).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_500_000_000 + i as u64 * 1000))
            .unwrap();
    }
    std::fs::set_permissions(
        project.join("run.sh"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    symlink("f00.txt", project.join("link-to-file")).unwrap();
    symlink("src", project.join("link-to-folder")).unwrap();
    symlink("nowhere", project.join("dangling")).unwrap();
    project
}

/// Every regular file under `root`.
fn tree_files(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut dirs = vec![root.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                dirs.push(entry.path());
            } else if kind.is_file() {
                files.push(entry.path());
            }
        }
    }
    files.sort();
    files
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Node {
    Dir(Option<u32>),
    /// Mode, modification time, contents.
    File(Option<u32>, Option<u64>, Vec<u8>),
    Link,
}

/// `tree` without file times, for copies that do not keep them.
fn timeless(tree: BTreeMap<String, Node>) -> BTreeMap<String, Node> {
    tree.into_iter()
        .map(|(rel, node)| match node {
            Node::File(mode, _, bytes) => (rel, Node::File(mode, None, bytes)),
            node => (rel, node),
        })
        .collect()
}

/// Checks that every file in `copied` has the mode and time of its source,
/// as `source` (following links) reports them.
fn assert_kept(
    copied: &BTreeMap<String, Node>,
    source: impl Fn(&str) -> (Option<u32>, Option<u64>),
) {
    let mut files = 0;
    for (rel, node) in copied {
        if let Node::File(mode, modified, _) = node {
            assert_eq!((*mode, *modified), source(rel), "{rel}");
            files += 1;
        }
    }
    assert!(files > 60, "{files}");
}

/// Every entry under the remote folder `root`, relative.
async fn remote_tree(fs: &dyn RemoteFs, root: &str) -> BTreeMap<String, Node> {
    let mut out = BTreeMap::new();
    let mut dirs = vec![String::new()];
    while let Some(dir) = dirs.pop() {
        let path = if dir.is_empty() {
            root.to_owned()
        } else {
            format!("{root}/{dir}")
        };
        for entry in fs.list_dir_no_follow(&path).await.unwrap() {
            let rel = if dir.is_empty() {
                entry.name.clone()
            } else {
                format!("{dir}/{}", entry.name)
            };
            let node = match entry.kind {
                FileKind::Dir => {
                    dirs.push(rel.clone());
                    Node::Dir(entry.permissions)
                }
                FileKind::File => Node::File(
                    entry.permissions,
                    entry.modified,
                    fs.read_file(&format!("{root}/{rel}")).await.unwrap(),
                ),
                _ => Node::Link,
            };
            out.insert(rel, node);
        }
    }
    out
}

/// Every entry under the local folder `root`, relative.
#[cfg(unix)]
fn local_tree(root: &Path) -> BTreeMap<String, Node> {
    use std::os::unix::fs::PermissionsExt;
    fn visit(root: &Path, dir: &Path, out: &mut BTreeMap<String, Node>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let rel = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let meta = std::fs::symlink_metadata(&path).unwrap();
            let mode = Some(meta.permissions().mode() & 0o7777);
            let node = if meta.file_type().is_symlink() {
                Node::Link
            } else if meta.is_dir() {
                visit(root, &path, out);
                Node::Dir(mode)
            } else {
                Node::File(mode, Some(seconds(&meta)), std::fs::read(&path).unwrap())
            };
            out.insert(rel, node);
        }
    }
    let mut out = BTreeMap::new();
    visit(root, root, &mut out);
    out
}

fn seconds(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .unwrap()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn queue(pack: bool, keep: bool) -> TransferQueue {
    let queue = TransferQueue::new(Arc::new(DiskFs), |_: &Transfer| {});
    queue.set_pack_folders(pack);
    queue.set_keep_metadata(keep);
    queue
}

async fn until(
    queue: &TransferQueue,
    id: TransferId,
    done: impl Fn(&TransferState) -> bool,
) -> Transfer {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let transfer = queue.list().into_iter().find(|t| t.id == id).unwrap();
            if done(&transfer.state) {
                return transfer;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out: {:#?}", queue.list()))
}

async fn finished(queue: &TransferQueue, id: TransferId) -> Transfer {
    let transfer = until(queue, id, |state| {
        matches!(
            state,
            TransferState::Done | TransferState::Failed { .. } | TransferState::Cancelled
        )
    })
    .await;
    assert_eq!(transfer.state, TransferState::Done, "{transfer:#?}");
    transfer
}

fn unique() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_packed_upload_matches_the_file_by_file_upload() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let scratch = tempfile::tempdir().unwrap();
    let project = local_project(scratch.path());
    let sftp = sftp(&sshd, scratch.path()).await;
    let fs = Arc::new(Counting {
        inner: sftp.clone(),
        file_reads: AtomicUsize::new(0),
        file_creates: AtomicUsize::new(0),
    });
    for keep in [true, false] {
        let times = |tree| if keep { tree } else { timeless(tree) };
        let base = format!("/home/tester/packed-up-{}", unique());
        for dir in ["", "/by-file", "/packed", "/merged"] {
            sftp.create_dir(&format!("{base}{dir}")).await.unwrap();
        }

        let by_file = queue(false, keep);
        let id = by_file.upload(fs.opener(), project.clone(), format!("{base}/by-file"));
        let reference = finished(&by_file, id).await;
        let expected = remote_tree(&*sftp, &format!("{base}/by-file/project")).await;
        let creates = fs.file_creates.swap(0, Ordering::SeqCst);
        assert!(creates >= reference.files_total as usize, "{creates}");
        if keep {
            assert_kept(&expected, |rel| {
                use std::os::unix::fs::PermissionsExt;
                let meta = std::fs::metadata(project.join(rel)).unwrap();
                (
                    Some(meta.permissions().mode() & 0o7777),
                    Some(seconds(&meta)),
                )
            });
            // Uploading again finds every file the same and asks nothing.
            let again = by_file.upload(fs.opener(), project.clone(), format!("{base}/by-file"));
            let done = finished(&by_file, again).await;
            assert_eq!(
                (done.files_done, done.bytes_done),
                (reference.files_done, reference.bytes_done)
            );
            assert_eq!(fs.file_creates.swap(0, Ordering::SeqCst), 0);
        }

        let packed = queue(true, keep);
        let id = packed.upload(fs.opener(), project.clone(), format!("{base}/packed"));
        let done = finished(&packed, id).await;
        assert_eq!(
            (done.files_done, done.bytes_done),
            (reference.files_done, reference.bytes_done)
        );
        assert_eq!(fs.file_creates.load(Ordering::SeqCst), 0);
        assert_eq!(
            times(remote_tree(&*sftp, &format!("{base}/packed/project")).await),
            times(expected.clone()),
            "keep: {keep}"
        );

        // Into a folder that exists: the conflict is answered before the
        // archive is extracted, and the rest is merged in.
        let merged = format!("{base}/merged/project");
        sftp.create_dir(&merged).await.unwrap();
        sftp.create_dir(&format!("{merged}/src")).await.unwrap();
        sftp.write_file(&format!("{merged}/src/f01.txt"), b"mine")
            .await
            .unwrap();
        let before = remote_tree(&*sftp, &merged).await;
        let id = packed.upload(fs.opener(), project.clone(), format!("{base}/merged"));
        until(&packed, id, |state| {
            matches!(state, TransferState::Conflict { .. })
        })
        .await;
        assert_eq!(remote_tree(&*sftp, &merged).await, before);
        packed.answer(id, ConflictAnswer::Skip);
        finished(&packed, id).await;
        assert_eq!(fs.file_creates.load(Ordering::SeqCst), 0);
        let mut expected_merge = expected;
        expected_merge.insert("src/f01.txt".into(), before["src/f01.txt"].clone());
        assert_eq!(
            times(remote_tree(&*sftp, &merged).await),
            times(expected_merge),
            "keep: {keep}"
        );
        // Nothing was left behind next to the folders.
        let names: Vec<String> = sftp
            .list_dir(&format!("{base}/merged"))
            .await
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, ["project"]);
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_packed_download_matches_the_file_by_file_download() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let scratch = tempfile::tempdir().unwrap();
    let project = local_project(scratch.path());
    let sftp = sftp(&sshd, scratch.path()).await;
    let fs = Arc::new(Counting {
        inner: sftp.clone(),
        file_reads: AtomicUsize::new(0),
        file_creates: AtomicUsize::new(0),
    });
    let base = format!("/home/tester/packed-down-{}", unique());
    sftp.create_dir(&base).await.unwrap();
    let upload = queue(false, true);
    finished(&upload, upload.upload(fs.opener(), project, base.clone())).await;
    // Links and modes on the Host, which a download handles as an upload
    // does: links to files are copied as files, the rest left out.
    sshd.run_as_tester(&format!(
        "cd {base}/project && chmod 755 f03.txt && chmod 700 src/deep \
         && ln -s f00.txt remote-link-to-file && ln -s src remote-link-to-folder \
         && ln -s nowhere remote-dangling && ln f06.txt hard-link-to-f06"
    ));
    let remote = format!("{base}/project");
    let mut sources = BTreeMap::new();
    for rel in local_tree(&scratch.path().join("project")).keys() {
        if let Ok(stat) = sftp.stat(&format!("{remote}/{rel}")).await {
            sources.insert(rel.clone(), (stat.permissions, stat.modified));
        }
    }
    for rel in ["remote-link-to-file", "hard-link-to-f06"] {
        let stat = sftp.stat(&format!("{remote}/{rel}")).await.unwrap();
        sources.insert(rel.to_owned(), (stat.permissions, stat.modified));
    }

    for keep in [true, false] {
        let times = |tree| if keep { tree } else { timeless(tree) };
        let local = scratch.path().join(format!("keep-{keep}"));
        let by_file_dir = local.join("by-file");
        std::fs::create_dir_all(&by_file_dir).unwrap();
        let by_file = queue(false, keep);
        let id = by_file.download(fs.opener(), remote.clone(), by_file_dir.clone());
        let reference = finished(&by_file, id).await;
        let reads = fs.file_reads.swap(0, Ordering::SeqCst);
        assert!(reads >= reference.files_total as usize, "{reads}");
        let expected = local_tree(&by_file_dir.join("project"));
        assert!(expected.contains_key("remote-link-to-file"));
        assert!(expected.contains_key("hard-link-to-f06"));
        if keep {
            assert_kept(&expected, |rel| sources[rel]);
        }

        let packed_dir = local.join("packed");
        std::fs::create_dir(&packed_dir).unwrap();
        let packed = queue(true, keep);
        let id = packed.download(fs.opener(), remote.clone(), packed_dir.clone());
        let done = finished(&packed, id).await;
        assert_eq!(
            (done.files_done, done.bytes_done),
            (reference.files_done, reference.bytes_done)
        );
        assert_eq!(fs.file_reads.swap(0, Ordering::SeqCst), 0);
        assert_eq!(
            times(local_tree(&packed_dir.join("project"))),
            times(expected),
            "keep: {keep}"
        );
        let names: Vec<_> = std::fs::read_dir(&packed_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, ["project"]);
    }
}
