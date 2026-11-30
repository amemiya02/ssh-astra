//! Packed folder transfers through TransferQueue, against a Host faked over
//! a local folder that answers `read_packed` with an archive: either a real
//! one of the members asked for, or a hostile one.
//! Unix only: the fake Host serves the local disk, and its paths must look
//! like a Host's (on Windows they are `\\?\C:\...`).
#![cfg(unix)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use sshastra_core::files::{
    ConflictAnswer, DiskBrowser, DiskFs, FileEntry, FileReader, FileStat, FileWriter,
    FsCapabilities, FsResult, OpenRemote, PackedRead, RemoteFs, Transfer, TransferId,
    TransferQueue, TransferState,
};
use sshastra_core::ssh::BoxFuture;

/// More files than a folder needs to be packed.
const FILES: usize = 40;

/// What the fake Host sends for `read_packed`.
enum Archive {
    /// The members asked for, as the Host's `tar` would.
    Real,
    /// These bytes, whatever was asked for.
    Hostile(Vec<u8>),
}

struct FakeHost {
    disk: DiskBrowser,
    archive: Mutex<Archive>,
    packed_reads: AtomicUsize,
    file_reads: AtomicUsize,
}

impl FakeHost {
    fn new(root: &Path) -> Arc<Self> {
        Arc::new(Self {
            disk: DiskBrowser::new(root.to_path_buf()),
            archive: Mutex::new(Archive::Real),
            packed_reads: AtomicUsize::new(0),
            file_reads: AtomicUsize::new(0),
        })
    }

    fn opener(self: &Arc<Self>) -> OpenRemote {
        let host = self.clone();
        Arc::new(move || {
            let host: Arc<dyn RemoteFs> = host.clone();
            Box::pin(async move { Ok(host) })
        })
    }
}

/// A tar header block (ustar) for `name`.
fn header(name: &str, flag: u8, size: u64, link: &str) -> [u8; 512] {
    let mut b = [0u8; 512];
    b[..name.len()].copy_from_slice(name.as_bytes());
    b[100..107].copy_from_slice(b"0000644");
    b[108..115].copy_from_slice(b"0000000");
    b[116..123].copy_from_slice(b"0000000");
    b[124..135].copy_from_slice(format!("{size:011o}").as_bytes());
    b[136..147].copy_from_slice(b"00000000000");
    b[156] = flag;
    b[157..157 + link.len()].copy_from_slice(link.as_bytes());
    b[257..263].copy_from_slice(b"ustar\0");
    b[263..265].copy_from_slice(b"00");
    b[148..156].fill(b' ');
    let sum: u32 = b.iter().map(|&x| u32::from(x)).sum();
    b[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
    b
}

/// Builds an archive entry by entry.
#[derive(Default)]
struct TarBuilder(Vec<u8>);

impl TarBuilder {
    fn file(mut self, name: &str, data: &[u8]) -> Self {
        self.0
            .extend_from_slice(&header(name, b'0', data.len() as u64, ""));
        self.0.extend_from_slice(data);
        self.0.resize(self.0.len().div_ceil(512) * 512, 0);
        self
    }

    fn link(mut self, name: &str, flag: u8, target: &str) -> Self {
        self.0.extend_from_slice(&header(name, flag, 0, target));
        self
    }

    fn finish(mut self) -> Vec<u8> {
        self.0.extend_from_slice(&[0; 1024]);
        self.0
    }
}

impl RemoteFs for FakeHost {
    fn capabilities(&self) -> FsCapabilities {
        FsCapabilities::ALL
    }
    fn packed_available(&self) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
    fn read_packed<'a>(
        &'a self,
        root: &'a str,
        members: &'a [String],
    ) -> BoxFuture<'a, FsResult<PackedRead>> {
        Box::pin(async move {
            self.packed_reads.fetch_add(1, Ordering::SeqCst);
            let bytes = match &*self.archive.lock().unwrap() {
                Archive::Hostile(bytes) => bytes.clone(),
                Archive::Real => {
                    let mut tar = TarBuilder::default();
                    for member in members {
                        let data = std::fs::read(Path::new(root).join(member)).unwrap();
                        tar = tar.file(&format!("./{member}"), &data);
                    }
                    tar.finish()
                }
            };
            Ok(PackedRead {
                archive: Box::new(std::io::Cursor::new(bytes)) as FileReader,
            })
        })
    }
    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        self.disk.home()
    }
    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        self.disk.canonicalize(path)
    }
    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        self.disk.list_dir(path)
    }
    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.disk.stat(path)
    }
    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.disk.lstat(path)
    }
    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.disk.create_dir(path)
    }
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.disk.rename(from, to)
    }
    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.disk.remove_file(path)
    }
    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.disk.remove_dir(path)
    }
    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        self.disk.set_permissions(path, mode)
    }
    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        self.file_reads.fetch_add(1, Ordering::SeqCst);
        self.disk.open_read_at(path, offset)
    }
    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.disk.open_write_at(path, offset)
    }
    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.disk.create_write(path)
    }
    fn create_new<'a>(
        &'a self,
        path: &'a str,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.disk.create_new(path, private)
    }
    fn publish_transfer<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.disk.publish_transfer(from, to, overwrite)
    }
}

/// A remote folder `project` with nested folders, an empty folder and
/// [`FILES`] files.
fn remote_project(root: &Path) -> PathBuf {
    let project = root.join("project");
    std::fs::create_dir_all(project.join("src/deep")).unwrap();
    std::fs::create_dir_all(project.join("empty")).unwrap();
    for i in 0..FILES {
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
    project
}

/// Every entry under `root`, relative: `None` for a folder, else the file's bytes.
fn tree(root: &Path) -> BTreeMap<String, Option<Vec<u8>>> {
    fn visit(root: &Path, dir: &Path, out: &mut BTreeMap<String, Option<Vec<u8>>>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let rel = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if path.is_dir() {
                out.insert(rel, None);
                visit(root, &path, out);
            } else {
                out.insert(rel, Some(std::fs::read(&path).unwrap()));
            }
        }
    }
    let mut out = BTreeMap::new();
    visit(root, root, &mut out);
    out
}

struct Harness {
    queue: TransferQueue,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
    host: Arc<FakeHost>,
    remote: PathBuf,
    local: PathBuf,
}

impl Harness {
    fn new() -> Self {
        let remote_dir = tempfile::tempdir().unwrap();
        let local_dir = tempfile::tempdir().unwrap();
        let remote = remote_dir.path().canonicalize().unwrap();
        let local = local_dir.path().canonicalize().unwrap();
        remote_project(&remote);
        Self {
            queue: TransferQueue::new(Arc::new(DiskFs), |_: &Transfer| {}),
            host: FakeHost::new(&remote),
            _dirs: (remote_dir, local_dir),
            remote,
            local,
        }
    }

    fn download(&self) -> TransferId {
        self.queue.download(
            self.host.opener(),
            self.remote.join("project").to_string_lossy().into_owned(),
            self.local.clone(),
        )
    }

    fn transfer(&self, id: TransferId) -> Transfer {
        self.queue.list().into_iter().find(|t| t.id == id).unwrap()
    }

    async fn until(&self, id: TransferId, done: impl Fn(&TransferState) -> bool) -> Transfer {
        let wait = async {
            loop {
                let transfer = self.transfer(id);
                if done(&transfer.state) {
                    return transfer;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .unwrap_or_else(|_| panic!("timed out: {:#?}", self.transfer(id)))
    }

    async fn finished(&self, id: TransferId) -> Transfer {
        self.until(id, |state| {
            matches!(
                state,
                TransferState::Done | TransferState::Failed { .. } | TransferState::Cancelled
            )
        })
        .await
    }
}

#[tokio::test]
async fn a_folder_with_many_files_downloads_as_one_archive() {
    let h = Harness::new();
    let id = h.download();
    let done = h.finished(id).await;
    assert_eq!(done.state, TransferState::Done);
    assert_eq!(done.files_done, FILES as u64);
    assert_eq!(
        tree(&h.local.join("project")),
        tree(&h.remote.join("project"))
    );
    assert_eq!(h.host.packed_reads.load(Ordering::SeqCst), 1);
    assert_eq!(h.host.file_reads.load(Ordering::SeqCst), 0);
}

/// The tree a download made, and whether anything appeared beside it.
fn outside(h: &Harness) -> Vec<String> {
    std::fs::read_dir(&h.local)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name != "project")
        .collect()
}

#[tokio::test]
async fn a_hostile_archive_is_refused_and_the_folder_copies_file_by_file() {
    let legit = "file 3\n".repeat(3);
    let absolute = std::env::temp_dir().join(format!("sshastra-escape-{}", std::process::id()));
    let cases: Vec<(&str, Vec<u8>)> = vec![
        (
            "a path out of the folder",
            TarBuilder::default()
                .file("./f03.txt", legit.as_bytes())
                .file("./../escaped.txt", b"evil")
                .finish(),
        ),
        (
            "an absolute path",
            TarBuilder::default()
                .file(&absolute.to_string_lossy(), b"evil")
                .finish(),
        ),
        (
            "a symlink out of the folder",
            TarBuilder::default()
                .link("./f00.txt", b'2', "../../escaped")
                .file("./f00.txt/x", b"evil")
                .finish(),
        ),
        (
            "a symlink inside the folder",
            TarBuilder::default()
                .link("./f00.txt", b'2', "f03.txt")
                .finish(),
        ),
        (
            "a hard link",
            TarBuilder::default()
                .file("./f03.txt", legit.as_bytes())
                .link("./f06.txt", b'1', "./f03.txt")
                .finish(),
        ),
        (
            "an entry not asked for",
            TarBuilder::default().file("./planted.sh", b"evil").finish(),
        ),
        (
            "the same entry twice",
            TarBuilder::default()
                .file("./f03.txt", legit.as_bytes())
                .file("./f03.txt", legit.as_bytes())
                .finish(),
        ),
        (
            "more bytes than listed",
            TarBuilder::default()
                .file("./f03.txt", format!("{legit}more").as_bytes())
                .finish(),
        ),
        (
            "a truncated archive",
            TarBuilder::default().file("./f03.txt", legit.as_bytes()).0[..700].to_vec(),
        ),
    ];
    for (case, bytes) in cases {
        let h = Harness::new();
        *h.host.archive.lock().unwrap() = Archive::Hostile(bytes);
        let id = h.download();
        let done = h.finished(id).await;
        assert_eq!(done.state, TransferState::Done, "{case}");
        assert_eq!(done.files_done, FILES as u64, "{case}");
        assert_eq!(
            tree(&h.local.join("project")),
            tree(&h.remote.join("project")),
            "{case}"
        );
        assert_eq!(outside(&h), Vec::<String>::new(), "{case}");
        assert!(!absolute.exists(), "{case}");
        assert_eq!(h.host.packed_reads.load(Ordering::SeqCst), 1, "{case}");
        let links = std::fs::read_dir(h.local.join("project"))
            .unwrap()
            .filter(|e| e.as_ref().unwrap().file_type().unwrap().is_symlink())
            .count();
        assert_eq!(links, 0, "{case}");
    }
}

#[tokio::test]
async fn conflicts_are_answered_before_anything_is_unpacked() {
    let theirs = "file 3\n".repeat(3).into_bytes();
    for (answer, f03, beside) in [
        (ConflictAnswer::Skip, b"mine".to_vec(), None),
        (ConflictAnswer::Overwrite, theirs.clone(), None),
        (
            ConflictAnswer::KeepBoth,
            b"mine".to_vec(),
            Some(theirs.clone()),
        ),
    ] {
        let h = Harness::new();
        std::fs::create_dir_all(h.local.join("project/src")).unwrap();
        std::fs::write(h.local.join("project/f03.txt"), b"mine").unwrap();
        let id = h.download();
        let asked = h
            .until(id, |state| matches!(state, TransferState::Conflict { .. }))
            .await;
        let TransferState::Conflict {
            path,
            source,
            destination,
        } = asked.state
        else {
            unreachable!()
        };
        assert_eq!(path, h.local.join("project/f03.txt").display().to_string());
        assert_eq!((source.size, destination.size), (theirs.len() as u64, 4));
        assert_eq!(h.host.packed_reads.load(Ordering::SeqCst), 0, "{answer:?}");
        h.queue.answer(id, answer);
        let done = h.finished(id).await;
        assert_eq!(done.state, TransferState::Done, "{answer:?}");
        assert_eq!(done.files_done, FILES as u64, "{answer:?}");
        assert_eq!(h.host.packed_reads.load(Ordering::SeqCst), 1, "{answer:?}");
        let mut expected_tree = tree(&h.remote.join("project"));
        expected_tree.insert("f03.txt".into(), Some(f03.clone()));
        if let Some(beside) = &beside {
            expected_tree.insert("f03 (1).txt".into(), Some(beside.clone()));
        }
        assert_eq!(tree(&h.local.join("project")), expected_tree, "{answer:?}");
        // Only the file to overwrite or keep beside copies on its own.
        let reads = usize::from(answer != ConflictAnswer::Skip);
        assert_eq!(
            h.host.file_reads.load(Ordering::SeqCst),
            reads,
            "{answer:?}"
        );
    }
}

#[tokio::test]
async fn turning_packing_off_copies_file_by_file() {
    let h = Harness::new();
    h.queue.set_pack_folders(false);
    let done = h.finished(h.download()).await;
    assert_eq!(done.state, TransferState::Done);
    assert_eq!(
        tree(&h.local.join("project")),
        tree(&h.remote.join("project"))
    );
    assert_eq!(h.host.packed_reads.load(Ordering::SeqCst), 0);
    assert_eq!(h.host.file_reads.load(Ordering::SeqCst), FILES);
}

/// Gives `path` the modification time `seconds`.
fn touch(path: &Path, seconds: u64) {
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(seconds))
        .unwrap();
}

/// Each file's modification time (seconds) and, on Unix, permissions.
fn metadata(root: &Path) -> BTreeMap<String, (u64, Option<u32>)> {
    tree(root)
        .into_iter()
        .filter(|(_, contents)| contents.is_some())
        .map(|(rel, _)| {
            let meta = std::fs::metadata(root.join(&rel)).unwrap();
            let modified = meta
                .modified()
                .unwrap()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs();
            #[cfg(unix)]
            let mode = {
                use std::os::unix::fs::PermissionsExt;
                Some(meta.permissions().mode() & 0o7777)
            };
            #[cfg(not(unix))]
            let mode = None;
            (rel, (modified, mode))
        })
        .collect()
}

#[tokio::test]
async fn a_packed_download_keeps_times_and_permissions() {
    let h = Harness::new();
    let project = h.remote.join("project");
    for (i, rel) in metadata(&project).keys().enumerate() {
        touch(&project.join(rel), 1_500_000_000 + i as u64);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if i % 2 == 0 { 0o640 } else { 0o755 };
            std::fs::set_permissions(project.join(rel), std::fs::Permissions::from_mode(mode))
                .unwrap();
        }
    }

    let done = h.finished(h.download()).await;
    assert_eq!(done.state, TransferState::Done);
    assert_eq!(h.host.packed_reads.load(Ordering::SeqCst), 1);
    assert_eq!(h.host.file_reads.load(Ordering::SeqCst), 0);
    assert_eq!(metadata(&h.local.join("project")), metadata(&project));
}

#[tokio::test]
async fn files_the_same_as_their_source_are_skipped_before_packing() {
    let h = Harness::new();
    let source = h.remote.join("project/f03.txt");
    let size = std::fs::metadata(&source).unwrap().len() as usize;
    touch(&source, 1_500_000_000);
    std::fs::create_dir_all(h.local.join("project")).unwrap();
    let mine = h.local.join("project/f03.txt");
    // Other bytes of the same size, at the same time.
    std::fs::write(&mine, vec![b'x'; size]).unwrap();
    touch(&mine, 1_500_000_000);

    // Asking about the file would never finish.
    let done = h.finished(h.download()).await;
    assert_eq!(done.state, TransferState::Done);
    assert_eq!(done.files_done, FILES as u64);
    assert_eq!(done.bytes_done, done.bytes_total);
    assert_eq!(std::fs::read(&mine).unwrap(), vec![b'x'; size]);
    assert_eq!(h.host.packed_reads.load(Ordering::SeqCst), 1);
    assert_eq!(h.host.file_reads.load(Ordering::SeqCst), 0);
}
