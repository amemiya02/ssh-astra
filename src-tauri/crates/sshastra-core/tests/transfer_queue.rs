//! TransferQueue against in-memory local and remote file systems.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use sshastra_core::files::{
    AfterQueue, ConflictAction, ConflictAnswer, ConflictDefault, ConflictSide, FileEntry, FileKind,
    FileReader, FileStat, FileWriter, FsCapabilities, FsError, FsRegistry, FsResult, KeptMetadata,
    LocalFs, OpenRemote, PackedKeep, PackedPublished, PackedWrite, QueueMove, RemoteFs,
    RemoteTransfer, StagedRemoteWrite, Transfer, TransferDirection, TransferHost, TransferQueue,
    TransferSettings, TransferState, STALL_AFTER,
};
use sshastra_core::hosts::HostId;
use sshastra_core::ssh::BoxFuture;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{futures::OwnedNotified, Notify, Semaphore};

#[tokio::test]
async fn a_failed_staged_write_preserves_the_original_and_removes_the_partial() {
    let fs = MemoryFs::new();
    fs.dir("/sample");
    fs.file("/sample/file", b"original");
    *fs.fail_write_after.lock().unwrap() = Some(3);
    assert!(
        StagedRemoteWrite::prepare(fs.clone(), "/sample/file", b"replacement")
            .await
            .is_err()
    );
    assert_eq!(fs.written_bytes.load(Ordering::SeqCst), 3);
    assert_eq!(
        fs.tree("/sample"),
        vec![("file".into(), Node::File(b"original".to_vec(), 0o644))]
    );
}

#[tokio::test]
async fn an_unavailable_atomic_replacement_preserves_the_original() {
    let fs = MemoryFs::new();
    fs.dir("/sample");
    fs.file("/sample/file", b"original");
    let staged = StagedRemoteWrite::prepare(fs.clone(), "/sample/file", b"replacement")
        .await
        .unwrap();
    assert!(staged.publish(&|| true).await.is_err());
    assert_eq!(
        fs.tree("/sample"),
        vec![("file".into(), Node::File(b"original".to_vec(), 0o644))]
    );
}

#[tokio::test]
async fn a_staged_write_is_published_only_while_authorized() {
    let fs = MemoryFs::new();
    fs.dir("/sample");
    let staged = StagedRemoteWrite::prepare(fs.clone(), "/sample/file", b"new file")
        .await
        .unwrap();
    assert!(!staged.publish(&|| false).await.unwrap());
    assert!(fs.tree("/sample").is_empty());

    let staged = StagedRemoteWrite::prepare(fs.clone(), "/sample/file", b"new file")
        .await
        .unwrap();
    assert!(staged.publish(&|| true).await.unwrap());
    assert_eq!(
        fs.read("/sample/file").as_deref(),
        Some(b"new file".as_slice())
    );
}

// ---------------------------------------------------------------------------
// An in-memory file system, usable as either side.

#[derive(Debug, Clone, PartialEq, Eq)]
enum Node {
    Dir,
    File(Vec<u8>, u32),
}

#[derive(Default)]
struct MemoryFs {
    nodes: Arc<Mutex<BTreeMap<String, Node>>>,
    /// When set, every read waits for a permit before it starts.
    gate: Option<Arc<Semaphore>>,
    reading: Arc<AtomicUsize>,
    max_reading: Arc<AtomicUsize>,
    read_bytes: Arc<AtomicUsize>,
    written_bytes: Arc<AtomicUsize>,
    fail_next_read: Mutex<HashSet<String>>,
    /// Reads of these files stop after their first chunk.
    break_reads: Mutex<HashMap<String, Break>>,
    /// Fail writes once this many bytes have reached a file.
    fail_write_after: Mutex<Option<usize>>,
    deny_creation: Mutex<HashSet<String>>,
    stage_open_gate: Mutex<Option<Arc<Semaphore>>>,
    stage_open_started: Notify,
    stage_close_gate: Mutex<Option<Arc<Semaphore>>>,
    stage_close_started: Arc<Notify>,
    pause_after_first: Mutex<Option<Arc<Notify>>>,
    /// The `limits@openssh.com` handle limit this server reports and enforces.
    handle_limit: Mutex<Option<usize>>,
    /// Files open for reading or writing.
    handles: Arc<AtomicUsize>,
    max_handles: Arc<AtomicUsize>,
    /// Remote requests by name.
    calls: Mutex<HashMap<&'static str, usize>>,
    /// Reads that found the end of a file.
    eof_reads: Arc<AtomicUsize>,
    /// Modification times by path; a file without one reports none.
    times: Mutex<HashMap<String, u64>>,
    /// When set, every folder listing waits for a permit before it answers.
    list_gate: Mutex<Option<Arc<Semaphore>>>,
    /// When set, this Host takes packed uploads (into nothing) and moves
    /// them into place once notified.
    packed_publish: Mutex<Option<Arc<Notify>>>,
    /// As remote: copies cannot continue mid-file here (Limited file access).
    no_resume: AtomicBool,
    /// Reads and writes asked to start mid-file.
    offset_opens: Arc<AtomicUsize>,
}

/// How a read stops partway through a file.
#[derive(Debug, Clone, Copy)]
enum Break {
    /// Waits forever (until the transfer is cancelled).
    Stall,
    StallAfter(u64),
    Fail,
}

impl MemoryFs {
    fn new() -> Arc<Self> {
        Arc::new(Self::empty())
    }

    fn empty() -> Self {
        let fs = Self::default();
        fs.dir("/");
        fs
    }

    fn gated() -> (Arc<Self>, Arc<Semaphore>) {
        let gate = Arc::new(Semaphore::new(0));
        let fs = Self {
            gate: Some(Arc::clone(&gate)),
            ..Self::empty()
        };
        (Arc::new(fs), gate)
    }

    fn dir(&self, path: &str) {
        self.nodes
            .lock()
            .unwrap()
            .insert(path.to_owned(), Node::Dir);
    }

    fn file(&self, path: &str, data: impl Into<Vec<u8>>) {
        self.nodes
            .lock()
            .unwrap()
            .insert(path.to_owned(), Node::File(data.into(), 0o644));
    }

    fn touch(&self, path: &str, modified: u64) {
        self.times.lock().unwrap().insert(path.to_owned(), modified);
    }

    fn modified(&self, path: &str) -> Option<u64> {
        self.times.lock().unwrap().get(path).copied()
    }

    fn read(&self, path: &str) -> Option<Vec<u8>> {
        match self.nodes.lock().unwrap().get(path)? {
            Node::File(data, _) => Some(data.clone()),
            Node::Dir => None,
        }
    }

    /// Every path under `root` (excluding it), relative, with its node.
    fn tree(&self, root: &str) -> Vec<(String, Node)> {
        let prefix = format!("{root}/");
        self.nodes
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(p, n)| Some((p.strip_prefix(&prefix)?.to_owned(), n.clone())))
            .collect()
    }

    fn break_reads(&self, path: &str, how: Break) {
        self.break_reads
            .lock()
            .unwrap()
            .insert(path.to_owned(), how);
    }

    fn fail_next_read(&self, path: &str) {
        self.fail_next_read.lock().unwrap().insert(path.to_owned());
    }

    fn count(&self, call: &'static str) {
        *self.calls.lock().unwrap().entry(call).or_default() += 1;
    }

    fn calls(&self, call: &str) -> usize {
        self.calls.lock().unwrap().get(call).copied().unwrap_or(0)
    }

    async fn list_gated(&self, path: &str) -> FsResult<Vec<FileEntry>> {
        self.count("list_dir");
        let gate = self.list_gate.lock().unwrap().clone();
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        self.list_path(path)
    }

    fn open_handle(&self) -> FsResult<Handle> {
        let open = self.handles.fetch_add(1, Ordering::SeqCst) + 1;
        let handle = Handle(Arc::clone(&self.handles));
        if self
            .handle_limit
            .lock()
            .unwrap()
            .is_some_and(|limit| open > limit)
        {
            return Err(FsError::Protocol("handle limit reached".into()));
        }
        self.max_handles.fetch_max(open, Ordering::SeqCst);
        Ok(handle)
    }

    fn stat_path(&self, path: &str) -> FsResult<FileStat> {
        let nodes = self.nodes.lock().unwrap();
        let node = nodes
            .get(path)
            .ok_or_else(|| FsError::NotFound(path.to_owned()))?;
        Ok(FileStat {
            modified: self.modified(path),
            ..stat(node)
        })
    }

    fn list_path(&self, path: &str) -> FsResult<Vec<FileEntry>> {
        let nodes = self.nodes.lock().unwrap();
        match nodes.get(path) {
            None => return Err(FsError::NotFound(path.to_owned())),
            Some(Node::File(..)) => return Err(FsError::NotADirectory(path.to_owned())),
            Some(Node::Dir) => {}
        }
        let prefix = if path == "/" {
            "/".to_owned()
        } else {
            format!("{path}/")
        };
        Ok(nodes
            .iter()
            .filter_map(|(p, node)| {
                let name = p.strip_prefix(&prefix)?;
                (!name.is_empty() && !name.contains('/')).then(|| {
                    let s = stat(node);
                    FileEntry {
                        name: name.to_owned(),
                        kind: s.kind,
                        size: s.size,
                        size_unknown: false,
                        modified: self.modified(p),
                        permissions: s.permissions,
                        uid: None,
                        gid: None,
                        link_target: None,
                    }
                })
            })
            .collect())
    }

    async fn open_read_path(&self, path: &str, offset: u64) -> FsResult<FileReader> {
        if offset != 0 {
            self.offset_opens.fetch_add(1, Ordering::SeqCst);
        }
        if self.fail_next_read.lock().unwrap().remove(path) {
            return Err(FsError::Protocol("read failed".into()));
        }
        let data = match self.nodes.lock().unwrap().get(path) {
            Some(Node::File(data, _)) => data.clone(),
            Some(Node::Dir) => return Err(FsError::Protocol("is a directory".into())),
            None => return Err(FsError::NotFound(path.to_owned())),
        };
        let handle = self.open_handle()?;
        let now = self.reading.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_reading.fetch_max(now, Ordering::SeqCst);
        let guard = Reading(Arc::clone(&self.reading));
        if let Some(gate) = &self.gate {
            gate.acquire().await.unwrap().forget();
        }
        let mut data = io::Cursor::new(data);
        data.set_position(offset);
        Ok(Box::new(MemoryReader {
            data,
            start: offset,
            bytes: self.read_bytes.clone(),
            stop: self.break_reads.lock().unwrap().get(path).copied(),
            pause: self
                .pause_after_first
                .lock()
                .unwrap()
                .as_ref()
                .map(|gate| Box::pin(gate.clone().notified_owned())),
            eof_reads: self.eof_reads.clone(),
            _guard: guard,
            _handle: handle,
        }))
    }

    fn create_write_path(&self, path: &str, exclusive: bool) -> FsResult<FileWriter> {
        let handle = self.open_handle()?;
        let mut nodes = self.nodes.lock().unwrap();
        let parent = path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let parent = if parent.is_empty() { "/" } else { parent };
        if nodes.get(parent) != Some(&Node::Dir) {
            return Err(FsError::NotFound(path.to_owned()));
        }
        if exclusive && nodes.contains_key(path) {
            return Err(FsError::AlreadyExists(path.to_owned()));
        }
        let mode = match nodes.get(path) {
            Some(Node::File(_, mode)) => *mode,
            None if self.deny_creation.lock().unwrap().contains(parent) => {
                return Err(FsError::PermissionDenied(path.to_owned()));
            }
            _ => 0o644,
        };
        nodes.insert(path.to_owned(), Node::File(Vec::new(), mode));
        // Writing a file gives it a time of its own, which this fake leaves unknown.
        self.times.lock().unwrap().remove(path);
        Ok(self.writer(path, 0, handle))
    }

    fn open_write_path(&self, path: &str, offset: u64) -> FsResult<FileWriter> {
        self.offset_opens.fetch_add(1, Ordering::SeqCst);
        let handle = self.open_handle()?;
        let nodes = self.nodes.lock().unwrap();
        if !matches!(nodes.get(path), Some(Node::File(..))) {
            return Err(FsError::NotFound(path.into()));
        }
        Ok(self.writer(path, offset as usize, handle))
    }

    fn writer(&self, path: &str, offset: usize, handle: Handle) -> FileWriter {
        let closing = self.stage_close_gate.lock().unwrap().clone().map(|gate| {
            let started = self.stage_close_started.clone();
            Box::pin(async move {
                started.notify_one();
                gate.acquire().await.unwrap().forget();
            }) as Pin<Box<dyn Future<Output = ()> + Send>>
        });
        Box::new(MemoryWriter {
            nodes: Arc::clone(&self.nodes),
            path: path.to_owned(),
            offset,
            bytes: self.written_bytes.clone(),
            limit: *self.fail_write_after.lock().unwrap(),
            closing,
            _handle: handle,
        })
    }

    fn set_mode(&self, path: &str, mode: u32) -> FsResult<()> {
        let mut nodes = self.nodes.lock().unwrap();
        match nodes.get_mut(path) {
            Some(Node::File(_, current)) => {
                *current = mode;
                Ok(())
            }
            _ => Err(FsError::NotFound(path.to_owned())),
        }
    }

    fn set_metadata_path(&self, path: &str, change: KeptMetadata) -> FsResult<()> {
        if let Some(mode) = change.permissions {
            self.set_mode(path, mode)?;
        }
        if let Some(modified) = change.modified {
            self.touch(path, modified);
        }
        Ok(())
    }

    fn create_dir_path(&self, path: &str) -> FsResult<()> {
        let mut nodes = self.nodes.lock().unwrap();
        if nodes.contains_key(path) {
            return Err(FsError::AlreadyExists(path.to_owned()));
        }
        nodes.insert(path.to_owned(), Node::Dir);
        Ok(())
    }

    fn remove_path(&self, path: &str, dir: bool) -> FsResult<()> {
        let mut nodes = self.nodes.lock().unwrap();
        match nodes.get(path) {
            None => return Err(FsError::NotFound(path.to_owned())),
            Some(Node::Dir) if !dir => return Err(FsError::Protocol("is a directory".into())),
            Some(Node::File(..)) if dir => return Err(FsError::NotADirectory(path.to_owned())),
            _ => {}
        }
        let parent = path
            .rsplit_once('/')
            .map(|(parent, _)| parent)
            .unwrap_or("");
        let parent = if parent.is_empty() { "/" } else { parent };
        if self.deny_creation.lock().unwrap().contains(parent) {
            return Err(FsError::PermissionDenied(path.to_owned()));
        }
        let prefix = format!("{path}/");
        if dir && nodes.keys().any(|p| p.starts_with(&prefix)) {
            return Err(FsError::Protocol("directory not empty".into()));
        }
        nodes.remove(path);
        self.times.lock().unwrap().remove(path);
        Ok(())
    }

    fn rename_path(&self, from: &str, to: &str, overwrite: bool) -> FsResult<()> {
        let mut nodes = self.nodes.lock().unwrap();
        let parent = to.rsplit_once('/').map(|(parent, _)| parent).unwrap_or("");
        let parent = if parent.is_empty() { "/" } else { parent };
        if self.deny_creation.lock().unwrap().contains(parent) {
            return Err(FsError::PermissionDenied(to.to_owned()));
        }
        if !overwrite && nodes.contains_key(to) {
            return Err(FsError::AlreadyExists(to.to_owned()));
        }
        let moved: Vec<String> = nodes
            .keys()
            .filter(|p| *p == from || p.starts_with(&format!("{from}/")))
            .cloned()
            .collect();
        if moved.is_empty() {
            return Err(FsError::NotFound(from.to_owned()));
        }
        let mut times = self.times.lock().unwrap();
        for old in moved {
            let new = format!("{to}{}", &old[from.len()..]);
            let node = nodes.remove(&old).unwrap();
            nodes.insert(new.clone(), node);
            match times.remove(&old) {
                Some(time) => times.insert(new, time),
                None => times.remove(&new),
            };
        }
        Ok(())
    }
}

fn stat(node: &Node) -> FileStat {
    let (kind, size, permissions) = match node {
        Node::Dir => (FileKind::Dir, 0, 0o755),
        Node::File(data, mode) => (FileKind::File, data.len() as u64, *mode),
    };
    FileStat {
        kind,
        size,
        modified: None,
        permissions: Some(permissions),
    }
}

struct Reading(Arc<AtomicUsize>);

impl Drop for Reading {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// An open file, counted while it lives.
struct Handle(Arc<AtomicUsize>);

impl Drop for Handle {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct MemoryReader {
    data: io::Cursor<Vec<u8>>,
    start: u64,
    bytes: Arc<AtomicUsize>,
    stop: Option<Break>,
    pause: Option<Pin<Box<OwnedNotified>>>,
    eof_reads: Arc<AtomicUsize>,
    _guard: Reading,
    _handle: Handle,
}

impl AsyncRead for MemoryReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.data.position() > self.start {
            if let Some(pause) = &mut self.pause {
                if pause.as_mut().poll(cx).is_pending() {
                    return Poll::Pending;
                }
                self.pause = None;
            }
        }
        match self.stop {
            Some(Break::Stall) if self.data.position() > self.start => return Poll::Pending,
            Some(Break::StallAfter(bytes)) if self.data.position() >= self.start + bytes => {
                return Poll::Pending;
            }
            Some(Break::Fail) if self.data.position() > self.start => {
                return Poll::Ready(Err(io::Error::other("connection lost")));
            }
            _ => {}
        }
        // A small chunk at a time, like a network read.
        let mut chunk = [0u8; 4096];
        let n = std::io::Read::read(&mut self.data, &mut chunk[..buf.remaining().min(4096)])?;
        if n == 0 && buf.remaining() > 0 {
            self.eof_reads.fetch_add(1, Ordering::SeqCst);
        }
        self.bytes.fetch_add(n, Ordering::SeqCst);
        buf.put_slice(&chunk[..n]);
        Poll::Ready(Ok(()))
    }
}

struct MemoryWriter {
    limit: Option<usize>,
    closing: Option<Pin<Box<dyn Future<Output = ()> + Send>>>,
    _handle: Handle,
    nodes: Arc<Mutex<BTreeMap<String, Node>>>,
    path: String,
    offset: usize,
    bytes: Arc<AtomicUsize>,
}

impl AsyncWrite for MemoryWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let mut nodes = self.nodes.lock().unwrap();
        let Some(Node::File(data, _)) = nodes.get_mut(&self.path) else {
            return Poll::Ready(Err(io::Error::other("file disappeared")));
        };
        let offset = self.offset;
        let len = self.limit.map_or(buf.len(), |limit| {
            buf.len().min(limit.saturating_sub(offset))
        });
        if len == 0 && !buf.is_empty() {
            return Poll::Ready(Err(io::Error::other("write failed")));
        }
        let end = offset + len;
        if data.len() < end {
            data.resize(end, 0);
        }
        data[offset..end].copy_from_slice(&buf[..len]);
        drop(nodes);
        self.offset = end;
        self.bytes.fetch_add(len, Ordering::SeqCst);
        Poll::Ready(Ok(len))
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if let Some(closing) = &mut self.closing {
            std::task::ready!(closing.as_mut().poll(cx));
            self.closing = None;
        }
        Poll::Ready(Ok(()))
    }
}

fn local_str(path: &Path) -> String {
    path.to_str().unwrap().replace('\\', "/")
}

impl LocalFs for MemoryFs {
    fn stat<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move { self.stat_path(&local_str(path)) })
    }
    fn lstat<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileStat>> {
        LocalFs::stat(self, path)
    }
    fn canonicalize<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<PathBuf>> {
        Box::pin(async move { Ok(path.to_path_buf()) })
    }
    fn list_dir<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move { self.list_gated(&local_str(path)).await })
    }
    fn open_read_at<'a>(
        &'a self,
        path: &'a Path,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        Box::pin(async move { self.open_read_path(&local_str(path), offset).await })
    }
    fn open_write_at<'a>(
        &'a self,
        path: &'a Path,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move { self.open_write_path(&local_str(path), offset) })
    }
    fn create_write<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move { self.create_write_path(&local_str(path), false) })
    }
    fn create_new<'a>(&'a self, path: &'a Path, _: bool) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move { self.create_write_path(&local_str(path), true) })
    }
    fn publish_transfer<'a>(
        &'a self,
        from: &'a Path,
        to: &'a Path,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.rename_path(&local_str(from), &local_str(to), overwrite) })
    }
    fn set_permissions<'a>(&'a self, path: &'a Path, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.set_mode(&local_str(path), mode) })
    }
    fn set_metadata<'a>(
        &'a self,
        path: &'a Path,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.set_metadata_path(&local_str(path), change) })
    }
    fn create_dir<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.create_dir_path(&local_str(path)) })
    }
    fn remove_file<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.remove_path(&local_str(path), false) })
    }
}

impl RemoteFs for MemoryFs {
    fn open_handle_limit(&self) -> BoxFuture<'_, Option<usize>> {
        Box::pin(async { *self.handle_limit.lock().unwrap() })
    }
    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        Box::pin(async { Ok("/".to_owned()) })
    }
    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move { Ok(path.to_owned()) })
    }
    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move { self.list_gated(path).await })
    }
    fn capabilities(&self) -> FsCapabilities {
        FsCapabilities {
            packed: self.packed_publish.lock().unwrap().is_some(),
            resume: !self.no_resume.load(Ordering::SeqCst),
            ..FsCapabilities::default()
        }
    }
    fn packed_available(&self) -> BoxFuture<'_, bool> {
        Box::pin(async { self.packed_publish.lock().unwrap().is_some() })
    }
    fn write_packed<'a>(
        &'a self,
        _base: &'a str,
        roots: &'a [String],
        _keep: PackedKeep,
    ) -> BoxFuture<'a, FsResult<PackedWrite>> {
        let placed = self.packed_publish.lock().unwrap().clone();
        let roots = roots.len();
        Box::pin(async move {
            let placed = placed.ok_or(FsError::ArchiveUnavailable)?;
            Ok(PackedWrite {
                archive: Box::new(tokio::io::sink()),
                published: Box::pin(async move {
                    placed.notified().await;
                    PackedPublished {
                        roots,
                        result: Ok(()),
                    }
                }),
            })
        })
    }
    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.count("stat");
        Box::pin(async move { self.stat_path(path) })
    }
    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        Box::pin(self.open_read_path(path, offset))
    }
    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move { self.open_write_path(path, offset) })
    }
    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move { self.create_write_path(path, false) })
    }
    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.count("lstat");
        Box::pin(async move { self.stat_path(path) })
    }
    fn create_new<'a>(&'a self, path: &'a str, _: bool) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let gate = self.stage_open_gate.lock().unwrap().clone();
            if let Some(gate) = gate {
                self.stage_open_started.notify_one();
                gate.acquire().await.unwrap().forget();
            }
            self.create_write_path(path, true)
        })
    }
    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.create_dir_path(path) })
    }
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.rename_path(from, to, false) })
    }
    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.remove_path(path, false) })
    }
    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.remove_path(path, true) })
    }
    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.set_mode(path, mode) })
    }
    fn set_metadata<'a>(
        &'a self,
        path: &'a str,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { self.set_metadata_path(path, change) })
    }
}

// ---------------------------------------------------------------------------
// Harness.

struct Harness {
    queue: TransferQueue,
    local: Arc<MemoryFs>,
    remote: Arc<MemoryFs>,
    events: Arc<Mutex<Vec<Transfer>>>,
}

impl Harness {
    fn new() -> Self {
        Self::with(MemoryFs::new(), MemoryFs::new())
    }

    fn with(local: Arc<MemoryFs>, remote: Arc<MemoryFs>) -> Self {
        let events: Arc<Mutex<Vec<Transfer>>> = Arc::default();
        let sink = Arc::clone(&events);
        let queue = TransferQueue::new(local.clone(), move |t: &Transfer| {
            sink.lock().unwrap().push(t.clone());
        });
        Self {
            queue,
            local,
            remote,
            events,
        }
    }

    fn opener(&self) -> OpenRemote {
        let remote = Arc::clone(&self.remote);
        Arc::new(move || {
            let remote: Arc<dyn RemoteFs> = remote.clone();
            Box::pin(async move { Ok(remote) })
        })
    }

    fn upload(&self, local: &str, remote_dir: &str) -> sshastra_core::files::TransferId {
        self.queue
            .upload(self.opener(), PathBuf::from(local), remote_dir.to_owned())
    }

    fn download(&self, remote: &str, local_dir: &str) -> sshastra_core::files::TransferId {
        self.queue
            .download(self.opener(), remote.to_owned(), PathBuf::from(local_dir))
    }

    fn transfer(&self, id: sshastra_core::files::TransferId) -> Transfer {
        self.queue
            .list()
            .into_iter()
            .find(|t| t.id == id)
            .expect("transfer is listed")
    }

    /// Waits until `done` holds for the queue's transfers.
    async fn until(&self, what: &str, done: impl Fn(&[Transfer]) -> bool) {
        self.until_for(what, Duration::from_secs(5), done).await;
    }

    /// [`Self::until`], giving up after `limit` (of a paused clock's time, too).
    async fn until_for(&self, what: &str, limit: Duration, done: impl Fn(&[Transfer]) -> bool) {
        let wait = async {
            loop {
                if done(&self.queue.list()) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        };
        if tokio::time::timeout(limit, wait).await.is_err() {
            panic!("timed out waiting for {what}: {:#?}", self.queue.list());
        }
    }

    async fn until_state(&self, id: sshastra_core::files::TransferId, state: TransferState) {
        let what = format!("{state:?}");
        self.until(&what, |all| {
            all.iter().any(|t| t.id == id && t.state == state)
        })
        .await;
    }

    async fn until_settled(&self) {
        self.until("every transfer to finish", |all| {
            all.iter().all(|t| {
                matches!(
                    t.state,
                    TransferState::Done | TransferState::Failed { .. } | TransferState::Cancelled
                )
            })
        })
        .await;
    }

    fn events_for(&self, id: sshastra_core::files::TransferId) -> Vec<Transfer> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|t| t.id == id)
            .cloned()
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Tests.

fn remote_endpoint(fs: &Arc<MemoryFs>, id: &str, name: &str) -> RemoteTransfer {
    let fs = fs.clone();
    RemoteTransfer {
        host: TransferHost {
            id: HostId::from(id.to_owned()),
            name: name.to_owned(),
            temporary: false,
            elevated_fs: None,
        },
        open: Arc::new(move || {
            let fs: Arc<dyn RemoteFs> = fs.clone();
            Box::pin(async move { Ok(fs) })
        }),
    }
}

#[tokio::test]
async fn a_disconnected_host_transfer_waits_for_both_hosts_and_retries_once() {
    let h = Harness::new();
    let source = MemoryFs::new();
    source.file("/payload", "contents");
    h.remote.dir("/incoming");

    let mut from = remote_endpoint(&source, "source", "Source");
    let mut to = remote_endpoint(&h.remote, "target", "Target");
    let source_live = Arc::new(AtomicBool::new(true));
    let target_live = Arc::new(AtomicBool::new(true));
    let refuse_source = Arc::new(AtomicBool::new(true));
    let source_id = from.host.id.clone();
    let target_id = to.host.id.clone();
    let restore = |host: &HostId, live: &Arc<AtomicBool>| {
        live.store(true, Ordering::SeqCst);
        let live = live.clone();
        h.queue
            .connection_restored(host, Box::new(move || live.load(Ordering::SeqCst)));
    };
    restore(&source_id, &source_live);
    restore(&target_id, &target_live);
    let original = from.open;
    from.open = Arc::new({
        let source_live = source_live.clone();
        let refuse_source = refuse_source.clone();
        move || {
            if refuse_source.load(Ordering::SeqCst) {
                source_live.store(false, Ordering::SeqCst);
                Box::pin(async { Err(FsError::NotConnected) })
            } else {
                original()
            }
        }
    });
    let original = to.open;
    to.open = Arc::new({
        let target_live = target_live.clone();
        move || {
            if !target_live.load(Ordering::SeqCst) {
                Box::pin(async { Err(FsError::NotConnected) })
            } else {
                original()
            }
        }
    });

    target_live.store(false, Ordering::SeqCst);
    let id = h
        .queue
        .copy_remote(from, "/payload".into(), to, "/incoming".into());
    let failed = TransferState::Failed {
        message: "not connected".into(),
    };
    h.until_state(id, failed.clone()).await;
    restore(
        &HostId::from("unrelated".to_owned()),
        &Arc::new(AtomicBool::new(true)),
    );
    restore(&source_id, &source_live);
    assert_eq!(h.transfer(id).state, failed);
    restore(&target_id, &target_live);
    h.until("two failed attempts", |_| {
        h.events_for(id)
            .iter()
            .filter(|t| t.state == failed)
            .count()
            == 2
    })
    .await;

    refuse_source.store(false, Ordering::SeqCst);
    restore(&source_id, &source_live);
    restore(&target_id, &target_live);
    assert_eq!(h.transfer(id).state, failed);
    h.queue.retry(id);
    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.remote.read("/incoming/payload").unwrap(), b"contents");
}

#[tokio::test]
async fn a_transfer_resumes_when_reconnect_precedes_the_failure_event() {
    let h = Harness::new();
    h.local.file("/payload", "contents");
    h.remote.dir("/incoming");
    let host = HostId::from("host".to_owned());
    let live = Arc::new(AtomicBool::new(true));
    h.queue.connection_restored(
        &host,
        Box::new({
            let live = live.clone();
            move || live.load(Ordering::SeqCst)
        }),
    );

    let started = Arc::new(Notify::new());
    let finish = Arc::new(Notify::new());
    let opener = h.opener();
    let open: OpenRemote = Arc::new({
        let first = AtomicBool::new(true);
        let started = started.clone();
        let finish = finish.clone();
        move || {
            if first.swap(false, Ordering::SeqCst) {
                let finish = finish.clone();
                started.notify_one();
                Box::pin(async move {
                    finish.notified().await;
                    Err(FsError::NotConnected)
                })
            } else {
                opener()
            }
        }
    });
    let target = RemoteTransfer {
        host: TransferHost {
            id: host.clone(),
            name: "Host".into(),
            temporary: false,
            elevated_fs: None,
        },
        open,
    };
    let id = h
        .queue
        .upload_to(target, "/payload".into(), "/incoming".into());
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    live.store(false, Ordering::SeqCst);
    h.queue.connection_restored(&host, Box::new(|| true));
    finish.notify_one();

    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.remote.read("/incoming/payload").unwrap(), b"contents");
}

#[tokio::test]
async fn a_permission_failure_stays_failed_when_the_host_reconnects() {
    let h = Harness::new();
    h.local.file("/payload", "contents");
    h.remote.dir("/incoming");
    h.remote
        .deny_creation
        .lock()
        .unwrap()
        .insert("/incoming".into());
    let host = HostId::from("host".to_owned());
    h.queue.connection_restored(&host, Box::new(|| true));
    let id = h.queue.upload_to(
        remote_endpoint(&h.remote, "host", "Host"),
        "/payload".into(),
        "/incoming".into(),
    );
    h.until_settled().await;
    let failure = h.transfer(id).state;
    assert!(
        matches!(&failure, TransferState::Failed { message } if message.starts_with("permission denied:"))
    );

    h.remote.deny_creation.lock().unwrap().clear();
    h.queue.connection_restored(&host, Box::new(|| true));
    assert_eq!(h.transfer(id).state, failure);
    assert_eq!(h.remote.read("/incoming/payload"), None);
}

#[tokio::test]
async fn copying_between_hosts_preserves_the_nested_tree_and_identifies_both_hosts() {
    let h = Harness::new();
    let source = MemoryFs::new();
    source.dir("/site");
    source.file("/site/index.html", "<h1>");
    source.dir("/site/assets");
    source.dir("/site/assets/empty");
    source.file("/site/assets/app.js", "js");
    h.remote.dir("/incoming");

    let id = h.queue.copy_remote(
        remote_endpoint(&source, "source", "Web"),
        "/site".into(),
        remote_endpoint(&h.remote, "target", "Backup"),
        "/incoming".into(),
    );
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.tree("/incoming/site"), source.tree("/site"));
    assert_eq!(h.local.written_bytes.load(Ordering::SeqCst), 0);
    let transfer = h.transfer(id);
    assert_eq!(transfer.direction, TransferDirection::Copy);
    assert_eq!(transfer.source, "/site");
    assert_eq!(transfer.target, "/incoming/site");
    assert_eq!(transfer.source_host.unwrap().name, "Web");
    assert_eq!(
        transfer.target_host.unwrap().id,
        HostId::from("target".to_owned())
    );
    assert_eq!((transfer.files_done, transfer.files_total), (2, 2));
    assert_eq!((transfer.bytes_done, transfer.bytes_total), (6, 6));
}

#[tokio::test]
async fn cancelling_a_host_copy_preserves_the_conflicting_destination_and_releases_its_slot() {
    let h = Harness::new();
    let source = MemoryFs::new();
    source.file("/shared", vec![7; 10_000]);
    source.break_reads("/shared", Break::Stall);
    source.file("/next", "next");
    h.remote.dir("/backup");
    h.remote.file("/backup/shared", "original");
    h.queue.set_concurrency(1);
    let copy = |path: &str| {
        h.queue.copy_remote(
            remote_endpoint(&source, "source", "Web"),
            path.into(),
            remote_endpoint(&h.remote, "target", "Backup"),
            "/backup".into(),
        )
    };

    let first = copy("/shared");
    let next = copy("/next");
    assert_eq!(next_conflict(&h, first).await, "/backup/shared");
    assert_eq!(h.transfer(next).state, TransferState::Queued);
    h.queue.answer(first, ConflictAnswer::Overwrite);
    h.until("copy to make progress", |all| all[0].bytes_done > 0)
        .await;

    h.queue.cancel(first);
    h.until_state(first, TransferState::Cancelled).await;
    h.until_state(next, TransferState::Done).await;
    assert_eq!(
        h.remote.tree("/backup"),
        [
            ("next".into(), Node::File(b"next".to_vec(), 0o644)),
            ("shared".into(), Node::File(b"original".to_vec(), 0o644)),
        ]
    );
    assert_eq!(source.read("/shared"), Some(vec![7; 10_000]));
}

#[tokio::test]
async fn one_host_copy_does_not_block_the_same_path_on_another_destination() {
    let h = Harness::new();
    let source = MemoryFs::new();
    let other_target = MemoryFs::new();
    source.file("/shared", vec![7; 10_000]);
    source.break_reads("/shared", Break::Stall);
    h.queue.set_concurrency(2);

    let copy = |target, id| {
        h.queue.copy_remote(
            remote_endpoint(&source, "source", "Web"),
            "/shared".into(),
            remote_endpoint(target, id, id),
            "/".into(),
        )
    };
    let first = copy(&h.remote, "first-backup");
    h.until("first copy to make progress", |all| all[0].bytes_done > 0)
        .await;

    source.break_reads.lock().unwrap().remove("/shared");
    let second = copy(&other_target, "second-backup");
    h.until_state(second, TransferState::Done).await;
    assert_eq!(other_target.read("/shared"), Some(vec![7; 10_000]));
    assert_eq!(h.transfer(first).state, TransferState::Running);
    h.queue.cancel(first);
    h.until_state(first, TransferState::Cancelled).await;
}

#[tokio::test]
async fn uploading_a_file_copies_it_into_the_remote_directory() {
    let h = Harness::new();
    h.local.dir("/home");
    h.local.file("/home/notes.txt", "hello");
    h.remote.dir("/srv");

    let id = h.upload("/home/notes.txt", "/srv");
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/srv/notes.txt").unwrap(), b"hello");
    let t = h.transfer(id);
    assert_eq!(t.direction, TransferDirection::Upload);
    assert_eq!(h.queue.completed_download_path(id), None);
    assert_eq!(t.name, "notes.txt");
    assert_eq!((t.files_done, t.files_total), (1, 1));
    assert_eq!((t.bytes_done, t.bytes_total), (5, 5));
}

#[tokio::test]
async fn downloading_a_folder_recreates_its_nested_tree_locally() {
    let h = Harness::new();
    h.remote.dir("/srv");
    h.remote.dir("/srv/site");
    h.remote.file("/srv/site/index.html", "<h1>");
    h.remote.dir("/srv/site/assets");
    h.remote.dir("/srv/site/assets/img");
    h.remote
        .file("/srv/site/assets/img/logo.png", vec![7; 10_000]);
    h.remote.file("/srv/site/assets/app.js", "js");
    h.remote.dir("/srv/site/empty");
    h.local.dir("/dl");

    let source = remote_endpoint(&h.remote, "web", "Web");
    let label = source.host.clone();
    let id = h
        .queue
        .download_from(source, "/srv/site".into(), "/dl".into());
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.local.tree("/dl/site"), h.remote.tree("/srv/site"));
    let t = h.transfer(id);
    assert_eq!(t.name, "site");
    assert_eq!(t.source_host, Some(label));
    assert_eq!((t.files_done, t.files_total), (3, 3));
    assert_eq!((t.bytes_done, t.bytes_total), (10_006, 10_006));
    assert_eq!(
        h.queue.completed_download_path(id),
        Some(PathBuf::from("/dl/site"))
    );
    h.queue.remove(&[id]);
    assert_eq!(h.queue.completed_download_path(id), None);
}

#[tokio::test]
async fn uploading_into_an_existing_folder_merges_into_it() {
    let h = Harness::new();
    h.local.dir("/site");
    h.local.file("/site/new.txt", "new");
    h.remote.dir("/site");
    h.remote.file("/site/old.txt", "old");

    let id = h.upload("/site", "/");
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/site/old.txt").unwrap(), b"old");
    assert_eq!(h.remote.read("/site/new.txt").unwrap(), b"new");
}

#[tokio::test]
async fn at_most_the_concurrency_limit_runs_at_once_and_the_rest_wait() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    for i in 0..5 {
        h.local.file(&format!("/f{i}"), "x");
    }

    let ids: Vec<_> = (0..5).map(|i| h.upload(&format!("/f{i}"), "/")).collect();
    h.until("three reads to start", |_| {
        h.local.reading.load(Ordering::SeqCst) == 3
    })
    .await;
    tokio::time::sleep(Duration::from_millis(30)).await;

    let states: Vec<_> = ids.iter().map(|id| h.transfer(*id).state).collect();
    assert_eq!(
        states,
        [
            TransferState::Running,
            TransferState::Running,
            TransferState::Running,
            TransferState::Queued,
            TransferState::Queued,
        ]
    );

    gate.add_permits(100);
    h.until_settled().await;
    assert_eq!(h.local.max_reading.load(Ordering::SeqCst), 3);
    assert!(ids
        .iter()
        .all(|id| h.transfer(*id).state == TransferState::Done));
}

#[tokio::test]
async fn a_folders_files_copy_up_to_the_concurrency_limit_at_once() {
    for direction in [TransferDirection::Upload, TransferDirection::Download] {
        let (gated, gate) = MemoryFs::gated();
        let h = match direction {
            TransferDirection::Upload => Harness::with(gated, MemoryFs::new()),
            _ => Harness::with(MemoryFs::new(), gated),
        };
        let (source, target) = match direction {
            TransferDirection::Upload => (&h.local, &h.remote),
            _ => (&h.remote, &h.local),
        };
        h.queue.set_concurrency(4);
        source.dir("/up");
        source.dir("/up/sub");
        let files: Vec<_> = (0..10)
            .map(|i| {
                let dir = if i % 2 == 0 { "/up" } else { "/up/sub" };
                (format!("{dir}/f{i}"), vec![i as u8; 1000 + i])
            })
            .collect();
        for (path, data) in &files {
            source.file(path, data.clone());
        }

        let id = match direction {
            TransferDirection::Upload => h.upload("/up", "/"),
            _ => h.download("/up", "/"),
        };
        h.until("four files to start", |_| {
            source.reading.load(Ordering::SeqCst) == 4
        })
        .await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(source.reading.load(Ordering::SeqCst), 4);

        gate.add_permits(100);
        h.until_state(id, TransferState::Done).await;
        assert_eq!(source.max_reading.load(Ordering::SeqCst), 4);
        for (path, data) in &files {
            assert_eq!(target.read(path).as_ref(), Some(data), "{path}");
        }
        let t = h.transfer(id);
        let total: u64 = files.iter().map(|(_, data)| data.len() as u64).sum();
        assert_eq!((t.files_done, t.files_total), (10, 10));
        assert_eq!((t.bytes_done, t.bytes_total), (total, total));
        let bytes: Vec<_> = h.events_for(id).iter().map(|t| t.bytes_done).collect();
        assert!(bytes.windows(2).all(|w| w[0] <= w[1]), "{bytes:?}");
    }
}

#[tokio::test]
async fn a_folders_files_need_no_request_each_to_find_their_destination() {
    let h = Harness::new();
    h.local.dir("/new");
    h.remote.dir("/merge");
    h.remote.file("/merge/kept", "old");
    h.local.dir("/merge");
    for i in 0..5 {
        h.local.file(&format!("/new/f{i}"), format!("new{i}"));
        h.local.file(&format!("/merge/f{i}"), format!("merge{i}"));
    }

    let new = h.upload("/new", "/");
    h.until_state(new, TransferState::Done).await;
    let merged = h.upload("/merge", "/");
    h.until_state(merged, TransferState::Done).await;

    // One `stat` each to find whether the folder exists.
    assert_eq!((h.remote.calls("stat"), h.remote.calls("lstat")), (2, 0));
    for i in 0..5 {
        let read = |path: String| String::from_utf8(h.remote.read(&path).unwrap()).unwrap();
        assert_eq!(read(format!("/new/f{i}")), format!("new{i}"));
        assert_eq!(read(format!("/merge/f{i}")), format!("merge{i}"));
    }
    assert_eq!(h.remote.read("/merge/kept").unwrap(), b"old");

    h.local.dir("/down");
    let down = h.download("/new", "/down");
    h.until_state(down, TransferState::Done).await;
    assert_eq!(h.remote.eof_reads.load(Ordering::SeqCst), 0);
    assert_eq!(h.local.read("/down/new/f4").unwrap(), b"new4");
}

#[tokio::test]
async fn two_folders_copied_into_one_destination_at_once_ask_instead_of_failing() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    for (folder, byte) in [("/one/up", 1u8), ("/two/up", 2)] {
        h.local.dir(folder);
        for i in 0..6 {
            h.local.file(&format!("{folder}/f{i}"), vec![byte; 100]);
        }
    }
    let first = h.upload("/one/up", "/");
    h.until("the first folder to start copying", |_| {
        h.local.reading.load(Ordering::SeqCst) == 3
    })
    .await;
    let second = h.upload("/two/up", "/");
    h.until("the second folder to wait for the same files", |all| {
        all.iter().all(|t| t.state == TransferState::Running)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    gate.add_permits(1000);

    h.until("both to finish, answering every question", |all| {
        for t in all {
            if conflict_path(t).is_some() {
                h.queue.answer(t.id, ConflictAnswer::OverwriteAll);
            }
        }
        all.iter().all(|t| t.state.clone() == TransferState::Done)
    })
    .await;
    for id in [first, second] {
        assert_eq!(h.transfer(id).files_done, 6);
    }
    for i in 0..6 {
        let data = h.remote.read(&format!("/up/f{i}")).unwrap();
        assert!(
            data == vec![1; 100] || data == vec![2; 100],
            "f{i}: {data:?}"
        );
    }
    assert_eq!(h.remote.tree("/up").len(), 6);
}

#[tokio::test]
async fn folder_copies_keep_within_the_servers_handle_limit() {
    let h = Harness::new();
    // Three folders of four files at once would open nine handles.
    *h.remote.handle_limit.lock().unwrap() = Some(8);
    let gate = Arc::new(Semaphore::new(0));
    *h.remote.stage_close_gate.lock().unwrap() = Some(gate.clone());
    let folders = ["/a", "/b", "/c"];
    for folder in folders {
        h.local.dir(folder);
        for i in 0..4 {
            h.local
                .file(&format!("{folder}/f{i}"), format!("{folder}{i}"));
        }
    }

    let ids: Vec<_> = folders.iter().map(|folder| h.upload(folder, "/")).collect();
    h.until("every transfer to hold a file open", |_| {
        h.remote.handles.load(Ordering::SeqCst) == 3
    })
    .await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    *h.remote.stage_close_gate.lock().unwrap() = None;
    gate.add_permits(100);
    h.until_settled().await;

    assert!(h.remote.max_handles.load(Ordering::SeqCst) <= 8);
    for id in ids {
        assert_eq!(h.transfer(id).state, TransferState::Done);
    }
    for folder in folders {
        for i in 0..4 {
            let path = format!("{folder}/f{i}");
            assert_eq!(
                h.remote.read(&path),
                Some(format!("{folder}{i}").into_bytes())
            );
        }
    }
}

#[tokio::test]
async fn raising_the_concurrency_starts_waiting_transfers() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    h.queue.set_concurrency(1);
    for i in 0..3 {
        h.local.file(&format!("/f{i}"), "x");
        h.upload(&format!("/f{i}"), "/");
    }
    h.until("one read", |_| h.local.reading.load(Ordering::SeqCst) == 1)
        .await;

    h.queue.set_concurrency(3);

    h.until("three reads", |_| {
        h.local.reading.load(Ordering::SeqCst) == 3
    })
    .await;
    gate.add_permits(100);
    h.until_settled().await;
}

/// A local folder `/up` with `a`, `b` and `c`, all of which already exist
/// remotely (as "old").
fn conflicting_upload() -> Harness {
    let h = Harness::new();
    h.local.dir("/up");
    h.remote.dir("/up");
    for name in ["a", "b", "c"] {
        h.local.file(&format!("/up/{name}"), "new");
        h.remote.file(&format!("/up/{name}"), "old");
    }
    h
}

fn conflict_path(t: &Transfer) -> Option<String> {
    match &t.state {
        TransferState::Conflict { path, .. } => Some(path.clone()),
        _ => None,
    }
}

async fn next_conflict(h: &Harness, id: sshastra_core::files::TransferId) -> String {
    h.until("a conflict", |all| {
        all.iter().any(|t| t.id == id && conflict_path(t).is_some())
    })
    .await;
    conflict_path(&h.transfer(id)).unwrap()
}

#[tokio::test]
async fn a_file_the_same_as_its_source_is_skipped_and_counted_as_done() {
    let h = conflicting_upload();
    // Same size and time as the source: skipped, though the bytes differ.
    h.local.touch("/up/a", 1_700_000_000);
    h.remote.touch("/up/a", 1_700_000_000);
    // Another time: asked about.
    h.local.touch("/up/b", 1_700_000_000);
    h.remote.touch("/up/b", 1_600_000_000);
    h.remote.remove_path("/up/c", false).unwrap();

    let id = h.upload("/up", "/");
    assert_eq!(next_conflict(&h, id).await, "/up/b");
    h.queue.answer(id, ConflictAnswer::Overwrite);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/up/a").unwrap(), b"old");
    assert_eq!(h.remote.read("/up/b").unwrap(), b"new");
    assert_eq!(h.remote.read("/up/c").unwrap(), b"new");
    let done = h.transfer(id);
    assert_eq!((done.files_done, done.files_total), (3, 3));
    assert_eq!((done.bytes_done, done.bytes_total), (9, 9));
}

#[tokio::test]
async fn with_skipping_off_a_file_the_same_as_its_source_is_asked_about() {
    let h = conflicting_upload();
    h.queue.set_skip_identical(false);
    for side in [&h.local, &h.remote] {
        side.touch("/up/a", 1_700_000_000);
    }

    let id = h.upload("/up", "/");
    assert_eq!(next_conflict(&h, id).await, "/up/a");
    h.queue.answer(id, ConflictAnswer::OverwriteAll);
    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.remote.read("/up/a").unwrap(), b"new");
}

#[tokio::test]
async fn an_existing_file_is_overwritten_or_skipped_as_the_user_answers_each_time() {
    let h = conflicting_upload();
    let id = h.upload("/up", "/");

    assert_eq!(next_conflict(&h, id).await, "/up/a");
    h.queue.answer(id, ConflictAnswer::Overwrite);
    assert_eq!(next_conflict(&h, id).await, "/up/b");
    h.queue.answer(id, ConflictAnswer::Skip);
    assert_eq!(next_conflict(&h, id).await, "/up/c");
    h.queue.answer(id, ConflictAnswer::Overwrite);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/up/a").unwrap(), b"new");
    assert_eq!(h.remote.read("/up/b").unwrap(), b"old");
    assert_eq!(h.remote.read("/up/c").unwrap(), b"new");
    let t = h.transfer(id);
    assert_eq!((t.files_done, t.bytes_done), (3, 9));
}

#[tokio::test]
async fn overwrite_all_answers_every_later_conflict() {
    let h = conflicting_upload();
    let id = h.upload("/up", "/");

    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::OverwriteAll);
    h.until_state(id, TransferState::Done).await;

    for name in ["a", "b", "c"] {
        assert_eq!(h.remote.read(&format!("/up/{name}")).unwrap(), b"new");
    }
}

#[tokio::test]
async fn a_conflict_shows_the_size_and_time_of_both_files() {
    let h = Harness::new();
    h.local.file("/a", "newer");
    h.local.touch("/a", 1_700_000_000);
    h.remote.file("/a", "old");
    h.remote.touch("/a", 1_600_000_000);

    let id = h.upload("/a", "/");
    next_conflict(&h, id).await;

    assert_eq!(
        h.transfer(id).state,
        TransferState::Conflict {
            path: "/a".into(),
            source: ConflictSide {
                size: 5,
                modified: Some(1_700_000_000)
            },
            destination: ConflictSide {
                size: 3,
                modified: Some(1_600_000_000)
            },
        }
    );
    h.queue.answer(id, ConflictAnswer::Skip);
    h.until_state(id, TransferState::Done).await;
}

#[tokio::test]
async fn keep_both_copies_the_file_beside_the_existing_one_under_a_free_name() {
    let h = conflicting_upload();
    h.remote.file("/up/a (1)", "older");
    h.remote.file("/up/b.tar.gz", "old");
    h.local.file("/up/b.tar.gz", "new");
    let id = h.upload("/up", "/");

    assert_eq!(next_conflict(&h, id).await, "/up/a");
    h.queue.answer(id, ConflictAnswer::KeepBoth);
    assert_eq!(next_conflict(&h, id).await, "/up/b");
    h.queue.answer(id, ConflictAnswer::Skip);
    assert_eq!(next_conflict(&h, id).await, "/up/b.tar.gz");
    h.queue.answer(id, ConflictAnswer::KeepBoth);
    assert_eq!(next_conflict(&h, id).await, "/up/c");
    h.queue.answer(id, ConflictAnswer::Overwrite);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/up/a").unwrap(), b"old");
    assert_eq!(h.remote.read("/up/a (1)").unwrap(), b"older");
    assert_eq!(h.remote.read("/up/a (2)").unwrap(), b"new");
    assert_eq!(h.remote.read("/up/b").unwrap(), b"old");
    assert_eq!(h.remote.read("/up/b.tar.gz").unwrap(), b"old");
    assert_eq!(h.remote.read("/up/b.tar (1).gz").unwrap(), b"new");
    assert_eq!(h.remote.read("/up/c").unwrap(), b"new");
    assert_eq!(h.remote.tree("/up").len(), 7);
    let t = h.transfer(id);
    assert_eq!((t.files_done, t.files_total), (4, 4));
}

#[tokio::test]
async fn keep_both_downloads_beside_the_existing_local_file() {
    let h = Harness::new();
    h.remote.file("/notes.txt", "remote");
    h.local.dir("/down");
    h.local.file("/down/notes.txt", "local");
    let id = h.download("/notes.txt", "/down");

    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::KeepBoth);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.local.read("/down/notes.txt").unwrap(), b"local");
    assert_eq!(h.local.read("/down/notes (1).txt").unwrap(), b"remote");
}

#[tokio::test]
async fn overwrite_if_newer_replaces_only_files_older_than_their_source() {
    let h = conflicting_upload();
    // Older at the destination: replaced.
    h.local.touch("/up/a", 1_700_000_000);
    h.remote.touch("/up/a", 1_600_000_000);
    // Newer at the destination: kept.
    h.local.touch("/up/b", 1_600_000_000);
    h.remote.touch("/up/b", 1_700_000_000);
    // A time unknown: kept, as it cannot be shown to be older.
    h.local.touch("/up/c", 1_700_000_000);
    let id = h.upload("/up", "/");

    assert_eq!(next_conflict(&h, id).await, "/up/a");
    h.queue.answer(id, ConflictAnswer::OverwriteIfNewer);
    assert_eq!(next_conflict(&h, id).await, "/up/b");
    h.queue.answer(id, ConflictAnswer::OverwriteIfNewerAll);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/up/a").unwrap(), b"new");
    assert_eq!(h.remote.read("/up/b").unwrap(), b"old");
    assert_eq!(h.remote.read("/up/c").unwrap(), b"old");
    let t = h.transfer(id);
    assert_eq!((t.files_done, t.bytes_done), (3, 9));
}

#[tokio::test]
async fn keep_both_all_answers_every_later_conflict_of_the_transfer() {
    let h = conflicting_upload();
    let id = h.upload("/up", "/");

    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::KeepBothAll);
    h.until_state(id, TransferState::Done).await;

    for name in ["a", "b", "c"] {
        assert_eq!(h.remote.read(&format!("/up/{name}")).unwrap(), b"old");
        assert_eq!(h.remote.read(&format!("/up/{name} (1)")).unwrap(), b"new");
    }
    let asked = h
        .events_for(id)
        .iter()
        .filter_map(conflict_path)
        .collect::<HashSet<_>>();
    assert_eq!(asked, HashSet::from(["/up/a".to_owned()]));
}

#[tokio::test]
async fn skip_all_answers_every_later_conflict_of_the_same_batch() {
    let h = conflicting_upload();
    h.local.file("/d", "new");
    h.remote.file("/d", "old");
    h.queue.set_concurrency(1);
    let batch = h.queue.batch();
    let first = batch.upload(h.opener(), PathBuf::from("/up"), "/".into());
    let second = batch.upload(h.opener(), PathBuf::from("/d"), "/".into());

    next_conflict(&h, first).await;
    h.queue.answer(first, ConflictAnswer::SkipAll);
    h.until_settled().await;

    for path in ["/up/a", "/up/b", "/up/c", "/d"] {
        assert_eq!(h.remote.read(path).unwrap(), b"old", "{path}");
    }
    assert_eq!(h.transfer(second).state, TransferState::Done);
    assert!(h
        .events_for(second)
        .iter()
        .all(|t| conflict_path(t).is_none()));
}

/// Into an elevated File panel's folder (ADR 0005) each overwrite is
/// answered on its own: no answer to all and no default overwrites as root.
#[tokio::test]
async fn an_elevated_upload_asks_before_each_overwrite() {
    let h = conflicting_upload();
    h.queue
        .set_conflict_default(ConflictDefault::Overwrite.action());
    let remote = Arc::clone(&h.remote);
    let target = RemoteTransfer {
        host: TransferHost {
            id: HostId::from("root".to_owned()),
            name: "Root".to_owned(),
            temporary: false,
            elevated_fs: Some(FsRegistry::default().insert(remote.clone())),
        },
        open: Arc::new(move || {
            let fs: Arc<dyn RemoteFs> = remote.clone();
            Box::pin(async move { Ok(fs) })
        }),
    };
    let id = h
        .queue
        .upload_to(target, PathBuf::from("/up"), "/".to_owned());

    assert_eq!(next_conflict(&h, id).await, "/up/a");
    h.queue.answer(id, ConflictAnswer::OverwriteAll);
    assert_eq!(next_conflict(&h, id).await, "/up/b");
    h.queue.answer(id, ConflictAnswer::SkipAll);
    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.remote.read("/up/a").unwrap(), b"new");
    assert_eq!(h.remote.read("/up/b").unwrap(), b"old");
    assert_eq!(h.remote.read("/up/c").unwrap(), b"old");
}

#[tokio::test]
async fn an_answer_to_all_does_not_reach_another_batch() {
    let h = conflicting_upload();
    h.local.file("/d", "new");
    h.remote.file("/d", "old");
    h.queue.set_concurrency(1);
    let first = h.upload("/up", "/");
    let second = h.upload("/d", "/");

    next_conflict(&h, first).await;
    h.queue.answer(first, ConflictAnswer::OverwriteAll);

    assert_eq!(next_conflict(&h, second).await, "/d");
    h.queue.answer(second, ConflictAnswer::Skip);
    h.until_settled().await;
    for name in ["a", "b", "c"] {
        assert_eq!(h.remote.read(&format!("/up/{name}")).unwrap(), b"new");
    }
    assert_eq!(h.remote.read("/d").unwrap(), b"old");
}

#[tokio::test]
async fn an_answer_to_all_ends_with_its_batch() {
    let h = conflicting_upload();
    let batch = h.queue.batch();
    let id = batch.upload(h.opener(), PathBuf::from("/up"), "/".into());
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::SkipAll);
    h.until_settled().await;

    let again = batch.upload(h.opener(), PathBuf::from("/up"), "/".into());

    assert_eq!(next_conflict(&h, again).await, "/up/a");
}

#[tokio::test]
async fn a_default_answer_settles_every_conflict_without_asking() {
    for (default, a, a1) in [
        (ConflictAction::Overwrite, "new", None),
        (ConflictAction::Skip, "old", None),
        (ConflictAction::KeepBoth, "old", Some("new")),
        (ConflictAction::OverwriteIfNewer, "new", None),
    ] {
        let h = conflicting_upload();
        h.local.touch("/up/a", 1_700_000_000);
        h.remote.touch("/up/a", 1_600_000_000);
        h.queue.set_conflict_default(Some(default));
        let id = h.upload("/up", "/");
        h.until_state(id, TransferState::Done).await;

        assert_eq!(h.remote.read("/up/a").unwrap(), a.as_bytes(), "{default:?}");
        assert_eq!(
            h.remote.read("/up/a (1)"),
            a1.map(|data| data.as_bytes().to_vec()),
            "{default:?}"
        );
        assert!(
            h.events_for(id).iter().all(|t| conflict_path(t).is_none()),
            "{default:?}"
        );
    }
}

#[test]
fn the_default_answer_is_to_ask_and_an_unknown_one_reads_as_asking() {
    let read = |json: &str| {
        serde_json::from_str::<TransferSettings>(json)
            .unwrap()
            .conflict_answer
    };
    assert_eq!(read("{}"), ConflictDefault::Ask);
    assert_eq!(
        read(r#"{"conflictAnswer":"keepBoth"}"#),
        ConflictDefault::KeepBoth
    );
    assert_eq!(
        read(r#"{"conflictAnswer":"keepBoth"}"#).action(),
        Some(ConflictAction::KeepBoth)
    );
    for unknown in [r#""rename""#, "3", "null"] {
        let json = format!(r#"{{"conflictAnswer":{unknown},"concurrency":5}}"#);
        let settings: TransferSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(settings.conflict_answer, ConflictDefault::Ask, "{unknown}");
        assert_eq!(settings.concurrency, 5, "{unknown}");
    }
    assert_eq!(ConflictDefault::Ask.action(), None);
}

#[tokio::test]
async fn with_no_default_answer_a_conflict_is_asked_again() {
    let h = conflicting_upload();
    h.queue.set_conflict_default(Some(ConflictAction::Skip));
    h.queue.set_conflict_default(None);
    let id = h.upload("/up", "/");
    assert_eq!(next_conflict(&h, id).await, "/up/a");
}

#[tokio::test]
async fn cancelling_a_queued_transfer_never_starts_it() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    h.queue.set_concurrency(1);
    h.local.file("/a", "a");
    h.local.file("/b", "b");
    let a = h.upload("/a", "/");
    let b = h.upload("/b", "/");

    h.queue.cancel(b);
    gate.add_permits(100);
    h.until_settled().await;

    assert_eq!(h.transfer(a).state, TransferState::Done);
    assert_eq!(h.transfer(b).state, TransferState::Cancelled);
    assert_eq!(h.remote.read("/b"), None);
}

#[tokio::test]
async fn cancelling_a_running_transfer_stops_it_and_frees_its_slot() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    h.queue.set_concurrency(1);
    h.local.file("/a", "a");
    h.local.file("/b", "b");
    let a = h.upload("/a", "/");
    let b = h.upload("/b", "/");
    h.until("a to read", |_| h.local.reading.load(Ordering::SeqCst) == 1)
        .await;

    h.queue.cancel(a);
    h.until_state(a, TransferState::Cancelled).await;
    gate.add_permits(100);
    h.until_state(b, TransferState::Done).await;

    assert_eq!(h.local.reading.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn cancelling_overwrite_all_keeps_the_in_progress_original_and_finished_replacements() {
    let h = conflicting_upload();
    h.queue.set_keep_metadata(false);
    h.local.file("/up/b", vec![7u8; 10_000]);
    h.local.break_reads("/up/b", Break::Stall);
    h.remote.set_mode("/up/a", 0o750).unwrap();

    let id = h.upload("/up", "/");
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::OverwriteAll);
    // `c` copies alongside the stalled `b`.
    h.until("b to be partly written and c replaced", |all| {
        all[0].files_done == 2 && all[0].bytes_done > 6
    })
    .await;

    h.queue.cancel(id);
    h.until_state(id, TransferState::Cancelled).await;

    assert_eq!(
        h.remote.tree("/up"),
        [
            ("a".into(), Node::File(b"new".to_vec(), 0o750)),
            ("b".into(), Node::File(b"old".to_vec(), 0o644)),
            ("c".into(), Node::File(b"new".to_vec(), 0o644)),
        ]
    );
}

#[tokio::test]
async fn a_new_upload_is_visible_at_its_final_name_only_after_completion() {
    let h = Harness::new();
    let gate = Arc::new(Notify::new());
    *h.local.pause_after_first.lock().unwrap() = Some(gate.clone());
    h.local.file("/upload", vec![7; 10_000]);
    h.remote.dir("/remote");

    let id = h.upload("/upload", "/remote");
    h.until("upload to write its first chunk", |all| {
        all[0].bytes_done > 0
    })
    .await;
    assert_eq!(h.remote.read("/remote/upload"), None);
    let entries = h.remote.tree("/remote");
    assert_eq!(entries.len(), 1);
    assert!(entries[0].0.starts_with('.'));

    gate.notify_one();
    h.until_state(id, TransferState::Done).await;
    assert_eq!(
        h.remote.tree("/remote"),
        [("upload".into(), Node::File(vec![7; 10_000], 0o644))]
    );
}

#[tokio::test]
async fn a_new_download_leaves_a_file_created_at_its_final_name_during_copy() {
    let h = Harness::new();
    let gate = Arc::new(Notify::new());
    *h.remote.pause_after_first.lock().unwrap() = Some(gate.clone());
    h.remote.file("/download", vec![7; 10_000]);
    h.local.dir("/down");

    let id = h.download("/download", "/down");
    h.until("download to write its first chunk", |all| {
        all[0].bytes_done > 0
    })
    .await;
    h.local.file("/down/download", "created during copy");
    gate.notify_one();
    h.until_settled().await;

    assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));
    assert_eq!(
        h.local.read("/down/download").as_deref(),
        Some(&b"created during copy"[..])
    );
    assert_eq!(h.local.tree("/down").len(), 2);
    h.queue.retry(id);
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::Skip);
    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.local.tree("/down").len(), 1);
    assert_eq!(
        h.local.read("/down/download").as_deref(),
        Some(&b"created during copy"[..])
    );
}

#[tokio::test]
async fn a_copied_file_keeps_its_source_time_and_permissions() {
    let h = Harness::new();
    h.local.file("/upload", "up");
    h.local.set_mode("/upload", 0o750).unwrap();
    h.local.touch("/upload", 1_600_000_000);
    h.remote.file("/download", "down");
    h.remote.set_mode("/download", 0o600).unwrap();
    h.remote.touch("/download", 1_500_000_000);
    h.remote.dir("/up");
    h.local.dir("/down");

    let up = h.upload("/upload", "/up");
    let down = h.download("/download", "/down");
    h.until_state(up, TransferState::Done).await;
    h.until_state(down, TransferState::Done).await;

    let uploaded = RemoteFs::stat(&*h.remote, "/up/upload").await.unwrap();
    assert_eq!(
        (uploaded.modified, uploaded.permissions),
        (Some(1_600_000_000), Some(0o750))
    );
    let downloaded = LocalFs::stat(&*h.local, Path::new("/down/download"))
        .await
        .unwrap();
    assert_eq!(
        (downloaded.modified, downloaded.permissions),
        (Some(1_500_000_000), Some(0o600))
    );
}

#[tokio::test]
async fn an_overwritten_file_takes_its_source_time_and_permissions() {
    let h = conflicting_upload();
    h.local.set_mode("/up/a", 0o755).unwrap();
    h.local.touch("/up/a", 1_600_000_000);
    h.remote.set_mode("/up/a", 0o600).unwrap();

    let id = h.upload("/up", "/");
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::OverwriteAll);
    h.until_state(id, TransferState::Done).await;

    let a = RemoteFs::stat(&*h.remote, "/up/a").await.unwrap();
    assert_eq!(
        (a.modified, a.permissions),
        (Some(1_600_000_000), Some(0o755))
    );
}

#[tokio::test]
async fn a_private_upload_keeps_neither_time_nor_permissions() {
    let h = Harness::new();
    h.local.file("/image.png", "png");
    h.local.set_mode("/image.png", 0o755).unwrap();
    h.local.touch("/image.png", 1_600_000_000);
    h.remote.dir("/cache");

    let (_, complete) = h.queue.upload_private_file(
        remote_endpoint(&h.remote, "host", "Host"),
        PathBuf::from("/image.png"),
        "/cache".into(),
    );
    tokio::time::timeout(Duration::from_secs(5), complete)
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    let uploaded = RemoteFs::stat(&*h.remote, "/cache/image.png")
        .await
        .unwrap();
    assert_eq!(
        (uploaded.modified, uploaded.permissions),
        (None, Some(0o644))
    );
}

#[tokio::test]
async fn with_metadata_not_kept_a_copied_file_has_its_own_time() {
    let h = Harness::new();
    h.queue.set_keep_metadata(false);
    h.local.file("/upload", "up");
    h.local.set_mode("/upload", 0o750).unwrap();
    h.local.touch("/upload", 1_600_000_000);

    let id = h.upload("/upload", "/");
    h.until_state(id, TransferState::Done).await;

    let uploaded = RemoteFs::stat(&*h.remote, "/upload").await.unwrap();
    assert_eq!(
        (uploaded.modified, uploaded.permissions),
        (None, Some(0o644))
    );
}

#[tokio::test]
async fn with_metadata_not_kept_a_download_overwrite_preserves_permissions() {
    let h = Harness::new();
    h.queue.set_keep_metadata(false);
    h.remote.file("/download", "new");
    h.local.dir("/down");
    h.local.file("/down/download", "old");
    h.local.set_mode("/down/download", 0o640).unwrap();

    let id = h.download("/download", "/down");
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::Overwrite);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(
        h.local.tree("/down"),
        [("download".into(), Node::File(b"new".to_vec(), 0o640))]
    );
}

#[tokio::test]
async fn a_writable_file_in_a_read_only_directory_is_overwritten_with_a_warning() {
    let h = conflicting_upload();
    h.remote.deny_creation.lock().unwrap().insert("/up".into());

    let id = h.upload("/up", "/");
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::OverwriteAll);
    h.until_state(id, TransferState::Done).await;

    for name in ["a", "b", "c"] {
        assert_eq!(h.remote.read(&format!("/up/{name}")).unwrap(), b"new");
    }
    assert!(h.transfer(id).unprotected);
    assert!(h
        .events_for(id)
        .iter()
        .any(|t| t.unprotected && t.state == TransferState::Running));
}

#[tokio::test]
async fn a_stale_partial_does_not_block_a_warned_overwrite_in_a_read_only_directory() {
    let h = Harness::new();
    h.local.file("/file", vec![1; 10_000]);
    h.remote.dir("/up");
    h.remote.file("/up/file", "old");
    h.local.break_reads("/file", Break::Fail);

    let id = h.upload("/file", "/up");
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::Overwrite);
    h.until_settled().await;
    assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));
    assert_eq!(h.remote.tree("/up").len(), 2);

    let replacement = vec![2; 10_000];
    h.local.break_reads.lock().unwrap().clear();
    h.local.file("/file", replacement.clone());
    h.remote.deny_creation.lock().unwrap().insert("/up".into());
    h.queue.retry(id);
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::Overwrite);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/up/file"), Some(replacement));
    assert!(h.transfer(id).unprotected);
}

#[tokio::test]
async fn cancelling_while_staging_opens_does_not_fall_back_to_truncating_the_target() {
    let h = Harness::new();
    h.local.file("/file", "new");
    h.remote.file("/file", "original");
    h.remote.deny_creation.lock().unwrap().insert("/".into());
    let gate = Arc::new(Semaphore::new(0));
    *h.remote.stage_open_gate.lock().unwrap() = Some(gate.clone());

    let id = h.upload("/file", "/");
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::Overwrite);
    tokio::time::timeout(
        Duration::from_secs(5),
        h.remote.stage_open_started.notified(),
    )
    .await
    .unwrap();
    h.queue.cancel(id);
    gate.add_permits(1);
    h.until_state(id, TransferState::Cancelled).await;

    assert_eq!(h.remote.read("/file").as_deref(), Some(&b"original"[..]));
    assert!(h.events_for(id).iter().all(|t| !t.unprotected));
}

#[tokio::test]
async fn separate_queues_can_overwrite_the_same_destination_without_sharing_an_active_stage() {
    let remote = MemoryFs::new();
    remote.file("/file", "original");
    let first = Harness::with(MemoryFs::new(), remote.clone());
    let second = Harness::with(MemoryFs::new(), remote.clone());
    let gate = Arc::new(Notify::new());
    *first.local.pause_after_first.lock().unwrap() = Some(gate.clone());
    let first_bytes = vec![1; 10_000];
    let second_bytes = vec![2; 10_000];
    first.local.file("/file", first_bytes.clone());
    second.local.file("/file", second_bytes.clone());

    let a = first.upload("/file", "/");
    next_conflict(&first, a).await;
    first.queue.answer(a, ConflictAnswer::Overwrite);
    first
        .until("first copy to have written", |all| all[0].bytes_done > 0)
        .await;
    assert_eq!(remote.read("/file").as_deref(), Some(&b"original"[..]));

    let b = second.upload("/file", "/");
    next_conflict(&second, b).await;
    second.queue.answer(b, ConflictAnswer::Overwrite);
    second.until_state(b, TransferState::Done).await;
    assert_eq!(remote.read("/file"), Some(second_bytes));

    gate.notify_one();
    first.until_state(a, TransferState::Done).await;
    assert_eq!(remote.read("/file"), Some(first_bytes));
    assert_eq!(remote.list_path("/").unwrap().len(), 1);
}

#[tokio::test]
async fn an_interrupted_overwrite_keeps_the_original_in_both_directions() {
    let h = Harness::new();
    h.local.dir("/up");
    h.local.file("/up/upload", vec![7; 10_000]);
    h.remote.dir("/remote");
    h.remote.file("/remote/upload", "old upload");
    h.remote.file("/remote/download", vec![7; 10_000]);
    h.local.dir("/down");
    h.local.file("/down/download", "old download");
    *h.remote.fail_write_after.lock().unwrap() = Some(5000);
    *h.local.fail_write_after.lock().unwrap() = Some(5000);

    let upload = h.upload("/up/upload", "/remote");
    next_conflict(&h, upload).await;
    h.queue.answer(upload, ConflictAnswer::Overwrite);
    h.until_settled().await;
    let download = h.download("/remote/download", "/down");
    next_conflict(&h, download).await;
    h.queue.answer(download, ConflictAnswer::Overwrite);
    h.until_settled().await;

    for id in [upload, download] {
        let TransferState::Failed { message } = h.transfer(id).state else {
            panic!("expected write failure");
        };
        assert!(message.contains("write failed"), "{message}");
    }
    assert_eq!(
        h.remote.read("/remote/upload").as_deref(),
        Some(&b"old upload"[..])
    );
    assert_eq!(
        h.local.read("/down/download").as_deref(),
        Some(&b"old download"[..])
    );
    for (fs, dir, files) in [(&h.local, "/down", 2), (&h.remote, "/remote", 3)] {
        let tree = fs.tree(dir);
        assert_eq!(tree.len(), files);
        assert!(tree.iter().any(|(name, node)| name.starts_with('.')
            && matches!(node, Node::File(data, _) if data == &vec![7; 5000])));
    }
}

#[tokio::test]
async fn paused_transfers_keep_their_staged_bytes_and_release_the_slot() {
    for direction in [
        TransferDirection::Upload,
        TransferDirection::Download,
        TransferDirection::Copy,
    ] {
        let h = Harness::new();
        h.queue.set_concurrency(1);
        let other_remote = MemoryFs::new();
        let (source, target) = match direction {
            TransferDirection::Upload => (&h.local, &h.remote),
            TransferDirection::Download => (&h.remote, &h.local),
            TransferDirection::Copy => (&other_remote, &h.remote),
        };
        let bytes: Vec<_> = (0..400_000).map(|i| (i % 251) as u8).collect();
        let offset = 128 * 1024;
        source.file("/big", bytes.clone());
        source.break_reads("/big", Break::StallAfter(offset as u64));
        target.dir("/to");
        h.local.file("/next", "next");
        let id = match direction {
            TransferDirection::Upload => h.upload("/big", "/to"),
            TransferDirection::Download => h.download("/big", "/to"),
            TransferDirection::Copy => h.queue.copy_remote(
                remote_endpoint(source, "source", "Web"),
                "/big".into(),
                remote_endpoint(target, "target", "Backup"),
                "/to".into(),
            ),
        };
        let next = h.upload("/next", "/");
        h.until("a staged prefix", |_| {
            target.written_bytes.load(Ordering::SeqCst) == offset
        })
        .await;
        assert_eq!(h.transfer(next).state, TransferState::Queued);

        h.queue.pause(id);
        h.until_state(id, TransferState::Paused).await;
        h.until_state(next, TransferState::Done).await;

        assert_eq!(source.reading.load(Ordering::SeqCst), 0);
        assert_eq!(h.remote.read("/next"), Some(b"next".to_vec()));
        assert_eq!(h.transfer(id).bytes_done, offset as u64);
        assert_eq!(target.read("/to/big"), None);
        let entries = target.tree("/to");
        assert_eq!(entries.len(), 1);
        assert!(matches!(&entries[0].1, Node::File(data, _) if data == &bytes[..offset]));
        assert_eq!(
            source.read_bytes.load(Ordering::SeqCst),
            offset
                + if direction == TransferDirection::Upload {
                    4
                } else {
                    0
                }
        );

        source.break_reads.lock().unwrap().remove("/big");
        let read_before = source.read_bytes.load(Ordering::SeqCst);
        let written_before = target.written_bytes.load(Ordering::SeqCst);
        h.queue.resume(id);
        h.until_state(id, TransferState::Done).await;

        assert_eq!(
            target.written_bytes.load(Ordering::SeqCst) - written_before,
            bytes.len() - offset
        );
        assert!(source.read_bytes.load(Ordering::SeqCst) - read_before < bytes.len());
        assert_eq!(target.read("/to/big"), Some(bytes));
        assert_eq!(target.tree("/to").len(), 1);
    }
}

#[tokio::test]
async fn a_pausing_transfer_holds_its_slot_until_the_stage_closes() {
    let h = Harness::new();
    h.queue.set_concurrency(1);
    h.local.file("/big", vec![3; 8192]);
    h.local.break_reads("/big", Break::Stall);
    h.local.file("/next", "next");
    h.remote.dir("/to");
    let gate = Arc::new(Semaphore::new(0));
    *h.remote.stage_close_gate.lock().unwrap() = Some(gate.clone());
    let first = h.upload("/big", "/to");
    let next = h.upload("/next", "/");
    h.until("the first chunk", |_| {
        h.remote.written_bytes.load(Ordering::SeqCst) == 4096
    })
    .await;

    h.queue.pause(first);
    tokio::time::timeout(
        Duration::from_secs(5),
        h.remote.stage_close_started.notified(),
    )
    .await
    .unwrap();
    assert_eq!(h.transfer(first).state, TransferState::Running);
    assert_eq!(h.transfer(next).state, TransferState::Queued);

    h.queue.cancel(first);
    *h.remote.stage_close_gate.lock().unwrap() = None;
    gate.add_permits(1);
    h.until_state(first, TransferState::Cancelled).await;
    h.until_state(next, TransferState::Done).await;
    assert!(h.remote.tree("/to").is_empty());
}

#[tokio::test]
async fn another_transfer_can_publish_to_the_same_path_without_taking_the_paused_stage() {
    let h = Harness::new();
    let expected = vec![3; 300_000];
    let prefix = 128 * 1024;
    h.local.file("/file", expected.clone());
    h.local
        .break_reads("/file", Break::StallAfter(prefix as u64));
    h.local.file("/other/file", "other");
    h.remote.dir("/to");
    let first = h.upload("/file", "/to");
    h.until("the staged prefix", |_| {
        h.remote.written_bytes.load(Ordering::SeqCst) == prefix
    })
    .await;
    h.queue.pause(first);
    h.until_state(first, TransferState::Paused).await;

    let other = h.upload("/other/file", "/to");
    h.until_state(other, TransferState::Done).await;
    assert_eq!(h.remote.read("/to/file").as_deref(), Some(&b"other"[..]));

    h.local.break_reads.lock().unwrap().remove("/file");
    let written_before = h.remote.written_bytes.load(Ordering::SeqCst);
    h.queue.resume(first);
    assert_eq!(next_conflict(&h, first).await, "/to/file");
    assert_eq!(h.remote.read("/to/file").as_deref(), Some(&b"other"[..]));
    h.queue.answer(first, ConflictAnswer::Overwrite);
    h.until_state(first, TransferState::Done).await;
    assert_eq!(
        h.remote.written_bytes.load(Ordering::SeqCst) - written_before,
        expected.len() - prefix
    );
    assert_eq!(h.remote.read("/to/file"), Some(expected));
    assert_eq!(h.remote.tree("/to").len(), 1);
}

#[tokio::test]
async fn interrupted_transfers_resume_from_their_staged_bytes() {
    for direction in [
        TransferDirection::Upload,
        TransferDirection::Download,
        TransferDirection::Copy,
    ] {
        let h = Harness::new();
        let other_remote = MemoryFs::new();
        let (source, target) = match direction {
            TransferDirection::Upload => (&h.local, &h.remote),
            TransferDirection::Download => (&h.remote, &h.local),
            TransferDirection::Copy => (&other_remote, &h.remote),
        };
        let bytes: Vec<_> = (0..400_000).map(|i| (i % 251) as u8).collect();
        source.file("/big", bytes.clone());
        target.dir("/to");
        *target.fail_write_after.lock().unwrap() = Some(300_000);
        let id = match direction {
            TransferDirection::Upload => h.upload("/big", "/to"),
            TransferDirection::Download => h.download("/big", "/to"),
            TransferDirection::Copy => h.queue.copy_remote(
                remote_endpoint(source, "source", "Web"),
                "/big".into(),
                remote_endpoint(target, "target", "Backup"),
                "/to".into(),
            ),
        };
        h.until_settled().await;
        assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));
        assert_eq!(target.read("/to/big"), None);
        let entries = target.tree("/to");
        assert_eq!(entries.len(), 1);
        assert!(matches!(&entries[0].1, Node::File(data, _) if data == &bytes[..300_000]));

        *target.fail_write_after.lock().unwrap() = None;
        let attempt = h.events_for(id).len();
        let read_before = source.read_bytes.load(Ordering::SeqCst);
        let written_before = target.written_bytes.load(Ordering::SeqCst);
        h.queue.retry(id);
        h.until_state(id, TransferState::Done).await;
        assert_eq!(
            target.written_bytes.load(Ordering::SeqCst) - written_before,
            100_000
        );
        assert!(source.read_bytes.load(Ordering::SeqCst) - read_before < bytes.len());
        assert_eq!(target.read("/to/big"), Some(bytes));
        let events = h.events_for(id);
        assert!(events[attempt..]
            .iter()
            .any(|t| t.state == TransferState::Running && t.bytes_done == 300_000));
        assert!(
            events[attempt..].iter().all(|t| t.bytes_done > 0),
            "the retry briefly reset progress: {:?}",
            &events[attempt..]
        );
        assert_eq!(h.transfer(id).bytes_done, 400_000);
        assert_eq!(target.tree("/to").len(), 1);
    }
}

#[tokio::test]
async fn a_remote_end_that_cannot_resume_starts_each_retry_over() {
    for direction in [TransferDirection::Upload, TransferDirection::Download] {
        let h = Harness::new();
        h.remote.no_resume.store(true, Ordering::SeqCst);
        let (source, target) = match direction {
            TransferDirection::Upload => (&h.local, &h.remote),
            _ => (&h.remote, &h.local),
        };
        let bytes: Vec<_> = (0..400_000).map(|i| (i % 251) as u8).collect();
        source.file("/big", bytes.clone());
        target.dir("/to");
        *target.fail_write_after.lock().unwrap() = Some(300_000);
        let id = match direction {
            TransferDirection::Upload => h.upload("/big", "/to"),
            _ => h.download("/big", "/to"),
        };
        h.until_settled().await;
        assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));

        *target.fail_write_after.lock().unwrap() = None;
        let written_before = target.written_bytes.load(Ordering::SeqCst);
        h.queue.retry(id);
        h.until_state(id, TransferState::Done).await;

        assert_eq!(
            target.written_bytes.load(Ordering::SeqCst) - written_before,
            400_000,
            "{direction:?}"
        );
        assert_eq!(target.read("/to/big"), Some(bytes));
        assert_eq!(target.tree("/to").len(), 1);
        for side in [&h.local, &h.remote] {
            assert_eq!(side.offset_opens.load(Ordering::SeqCst), 0, "{direction:?}");
        }
    }
}

#[tokio::test]
async fn a_retry_copies_the_new_source_when_the_old_prefix_is_invalid() {
    // Same size with different contents, then a source shorter than the partial.
    for new_size in [160_000, 40_000] {
        let h = Harness::new();
        h.local.file("/file", vec![1; 160_000]);
        *h.remote.fail_write_after.lock().unwrap() = Some(80_000);
        let id = h.upload("/file", "/");
        h.until_settled().await;
        assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));

        let new_contents = vec![2; new_size];
        h.local.file("/file", new_contents.clone());
        *h.remote.fail_write_after.lock().unwrap() = None;
        let written = h.remote.written_bytes.load(Ordering::SeqCst);

        h.queue.retry(id);
        h.until_state(id, TransferState::Done).await;
        assert_eq!(h.remote.read("/file"), Some(new_contents));
        assert_eq!(
            h.remote.written_bytes.load(Ordering::SeqCst) - written,
            new_size
        );
    }
}

#[tokio::test]
async fn failing_to_open_a_changed_source_does_not_relabel_the_old_partial() {
    let h = Harness::new();
    let original = vec![1; 100_000];
    h.local.file("/file", original.clone());
    *h.remote.fail_write_after.lock().unwrap() = Some(80_000);
    let id = h.upload("/file", "/");
    h.until_settled().await;
    assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));

    // The source metadata changed, although the entire sampled tail matches.
    let mut replacement = original;
    replacement[0] = 2;
    h.local.file("/file", replacement.clone());
    h.local.set_mode("/file", 0o600).unwrap();
    h.local.fail_next_read("/file");
    *h.remote.fail_write_after.lock().unwrap() = None;

    h.queue.retry(id);
    h.until_settled().await;
    assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));

    h.queue.retry(id);
    h.until_state(id, TransferState::Done).await;
    assert!(h.remote.read("/file") == Some(replacement));
}

#[tokio::test]
async fn a_new_queue_can_adopt_or_replace_an_abandoned_stage() {
    for source_changed in [false, true] {
        let old = Harness::new();
        let size = 10_000;
        old.local.file("/file", vec![1; size]);
        old.local.break_reads("/file", Break::Fail);
        let id = old.upload("/file", "/");
        old.until_settled().await;
        assert!(matches!(
            old.transfer(id).state,
            TransferState::Failed { .. }
        ));
        assert_eq!(old.remote.written_bytes.load(Ordering::SeqCst), 4096);
        let h = Harness::with(old.local.clone(), old.remote.clone());
        drop(old);
        h.local.break_reads.lock().unwrap().clear();
        let bytes = vec![if source_changed { 2 } else { 1 }; size];
        h.local.file("/file", bytes.clone());

        let id = h.upload("/file", "/");
        h.until_state(id, TransferState::Done).await;
        assert_eq!(h.remote.read("/file"), Some(bytes));
        let written = h.remote.written_bytes.load(Ordering::SeqCst) - 4096;
        assert_eq!(written, if source_changed { size } else { size - 4096 });
    }
}

#[tokio::test]
async fn a_folder_paused_or_cancelled_with_files_in_flight_resumes_or_retries_them() {
    let prefix = 128 * 1024;
    let file = |i: u8| -> Vec<u8> { (0..300_000u32).map(|b| (b % 251) as u8 ^ i).collect() };
    for cancel in [false, true] {
        let h = Harness::new();
        h.local.dir("/up");
        for i in 0..3 {
            h.local.file(&format!("/up/f{i}"), file(i));
            h.local
                .break_reads(&format!("/up/f{i}"), Break::StallAfter(prefix as u64));
        }
        let id = h.upload("/up", "/");
        h.until("three staged prefixes", |_| {
            h.remote.written_bytes.load(Ordering::SeqCst) == 3 * prefix
        })
        .await;
        assert_eq!(h.transfer(id).bytes_done, 3 * prefix as u64);

        if cancel {
            h.queue.cancel(id);
            h.until_state(id, TransferState::Cancelled).await;
            h.until("the stages to be discarded", |_| {
                h.remote.tree("/up").is_empty()
            })
            .await;
        } else {
            h.queue.pause(id);
            h.until_state(id, TransferState::Paused).await;
            assert_eq!(h.local.reading.load(Ordering::SeqCst), 0);
            let stages = h.remote.tree("/up");
            assert_eq!(stages.len(), 3);
            assert!(stages.iter().all(|(name, _)| name.starts_with('.')));
        }

        h.local.break_reads.lock().unwrap().clear();
        let written_before = h.remote.written_bytes.load(Ordering::SeqCst);
        if cancel {
            h.queue.retry(id);
        } else {
            h.queue.resume(id);
        }
        h.until_state(id, TransferState::Done).await;
        let rest = if cancel {
            3 * 300_000
        } else {
            3 * (300_000 - prefix)
        };
        assert_eq!(
            h.remote.written_bytes.load(Ordering::SeqCst) - written_before,
            rest
        );
        for i in 0..3 {
            assert_eq!(h.remote.read(&format!("/up/f{i}")), Some(file(i)));
        }
        assert_eq!(h.remote.tree("/up").len(), 3);
        let t = h.transfer(id);
        assert_eq!((t.files_done, t.bytes_done), (3, 900_000));
    }
}

#[tokio::test]
async fn a_folder_upload_adopts_an_abandoned_stage_of_one_of_its_files() {
    let old = Harness::new();
    let size = 10_000;
    old.remote.dir("/up");
    old.local.file("/old/b", vec![1; size]);
    old.local.break_reads("/old/b", Break::Fail);
    let id = old.upload("/old/b", "/up");
    old.until_settled().await;
    assert!(matches!(
        old.transfer(id).state,
        TransferState::Failed { .. }
    ));
    let h = Harness::with(old.local.clone(), old.remote.clone());
    drop(old);
    h.local.dir("/up");
    h.local.file("/up/b", vec![1; size]);
    h.local.file("/up/c", "c");

    let id = h.upload("/up", "/");
    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.remote.read("/up/b"), Some(vec![1; size]));
    assert_eq!(h.remote.read("/up/c"), Some(b"c".to_vec()));
    assert_eq!(h.remote.tree("/up").len(), 2);
    let written = h.remote.written_bytes.load(Ordering::SeqCst) - 4096;
    assert_eq!(written, size - 4096 + 1);
}

#[tokio::test]
async fn removing_a_failed_download_deletes_its_staging_file() {
    let h = Harness::new();
    h.remote.file("/file", vec![1; 20_000]);
    h.local.dir("/down");
    *h.local.fail_write_after.lock().unwrap() = Some(5000);
    let id = h.download("/file", "/down");
    h.until_settled().await;
    assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));
    assert_eq!(h.local.tree("/down").len(), 1);

    h.queue.remove(&[id]);

    h.until("the abandoned download to be deleted", |all| {
        all.is_empty() && h.local.tree("/down").is_empty()
    })
    .await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_download_replaces_a_staging_symlink_without_writing_through_it() {
    use sshastra_core::files::DiskFs;
    use std::os::unix::fs::symlink;

    let h = Harness::new();
    let bytes = vec![9; 20_000];
    h.remote.file("/file", bytes.clone());
    h.remote.break_reads("/file", Break::Fail);
    let scratch = tempfile::tempdir().unwrap();
    let target = scratch.path().join("downloads");
    std::fs::create_dir(&target).unwrap();
    let queue = TransferQueue::new(Arc::new(DiskFs), |_| {});
    let id = queue.download(h.opener(), "/file".into(), target.clone());
    let wait = |condition: fn(&TransferState) -> bool| {
        let queue = &queue;
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if condition(&queue.list()[0].state) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
            })
            .await
            .unwrap();
        }
    };
    wait(|state| matches!(state, TransferState::Failed { .. })).await;
    let stage = std::fs::read_dir(&target)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(std::fs::read(&stage).unwrap(), &bytes[..4096]);
    std::fs::remove_file(&stage).unwrap();
    let other = scratch.path().join("other");
    std::fs::write(&other, &bytes[..4096]).unwrap();
    symlink(&other, &stage).unwrap();

    h.remote.break_reads.lock().unwrap().clear();
    queue.retry(id);
    wait(|state| *state == TransferState::Done).await;

    assert_eq!(std::fs::read(other).unwrap(), &bytes[..4096]);
    let file = target.join("file");
    assert!(std::fs::symlink_metadata(&file)
        .unwrap()
        .file_type()
        .is_file());
    assert_eq!(std::fs::read(file).unwrap(), bytes);
    assert!(!stage.exists());
}

#[tokio::test]
async fn a_failed_upload_removed_offline_is_cleaned_up_after_reconnect() {
    let h = Harness::new();
    h.local.file("/file", vec![1; 20_000]);
    h.remote.dir("/to");
    *h.remote.fail_write_after.lock().unwrap() = Some(5000);
    let connected = Arc::new(AtomicBool::new(true));
    let opens = Arc::new(AtomicUsize::new(0));
    let open: OpenRemote = {
        let connected = connected.clone();
        let opens = opens.clone();
        let remote = h.remote.clone();
        Arc::new(move || {
            let live = connected.load(Ordering::SeqCst);
            opens.fetch_add(1, Ordering::SeqCst);
            let remote: Arc<dyn RemoteFs> = remote.clone();
            Box::pin(async move {
                if live {
                    Ok(remote)
                } else {
                    Err(FsError::NotConnected)
                }
            })
        })
    };
    let id = h.queue.upload(open, PathBuf::from("/file"), "/to".into());
    h.until_settled().await;
    assert!(matches!(h.transfer(id).state, TransferState::Failed { .. }));
    assert_eq!(h.remote.tree("/to").len(), 1);

    connected.store(false, Ordering::SeqCst);
    h.queue.remove(&[id]);
    h.until("an offline cleanup attempt", |_| {
        opens.load(Ordering::SeqCst) == 2
    })
    .await;
    assert_eq!(h.remote.tree("/to").len(), 1);

    connected.store(true, Ordering::SeqCst);
    h.until("the orphaned upload to be deleted", |_| {
        h.remote.tree("/to").is_empty()
    })
    .await;
}

#[tokio::test]
async fn removing_a_failed_transfer_leaves_a_newer_transfers_stage_available() {
    let h = Harness::new();
    h.local.dir("/first");
    h.local.dir("/second");
    h.remote.dir("/to");
    h.local.file("/first/file", vec![1; 130_000]);
    h.local.file("/second/file", vec![2; 140_000]);
    *h.remote.fail_write_after.lock().unwrap() = Some(65_000);
    let first = h.upload("/first/file", "/to");
    h.until_settled().await;
    *h.remote.fail_write_after.lock().unwrap() = Some(75_000);
    let second = h.upload("/second/file", "/to");
    h.until_settled().await;
    assert!(matches!(
        h.transfer(second).state,
        TransferState::Failed { .. }
    ));
    assert!(matches!(&h.remote.tree("/to")[0].1, Node::File(data, _) if data == &vec![2; 75_000]));

    h.queue.remove(&[first]);
    tokio::task::yield_now().await;
    *h.remote.fail_write_after.lock().unwrap() = None;
    let written = h.remote.written_bytes.load(Ordering::SeqCst);
    h.queue.retry(second);
    h.until_state(second, TransferState::Done).await;
    assert_eq!(
        h.remote.written_bytes.load(Ordering::SeqCst) - written,
        65_000
    );
    assert_eq!(h.remote.read("/to/file"), Some(vec![2; 140_000]));
}

#[tokio::test]
async fn two_transfers_to_one_destination_can_finish_in_order() {
    let h = Harness::new();
    h.local.dir("/first");
    h.local.dir("/second");
    h.remote.dir("/to");
    h.local.file("/first/file", vec![1; 10_000]);
    h.local.file("/second/file", vec![2; 10_000]);
    let gate = Arc::new(Notify::new());
    *h.local.pause_after_first.lock().unwrap() = Some(gate.clone());
    let first = h.upload("/first/file", "/to");
    h.until("the first transfer to stage its bytes", |all| {
        all[0].bytes_done > 0
    })
    .await;
    *h.local.pause_after_first.lock().unwrap() = None;

    let second = h.upload("/second/file", "/to");
    tokio::task::yield_now().await;
    gate.notify_one();

    h.until_state(first, TransferState::Done).await;
    next_conflict(&h, second).await;
    h.queue.answer(second, ConflictAnswer::Overwrite);
    h.until_state(second, TransferState::Done).await;
    assert_eq!(
        h.remote.tree("/to"),
        [("file".into(), Node::File(vec![2; 10_000], 0o644))]
    );
}

#[tokio::test]
async fn cancelling_during_a_conflict_question_cancels_the_transfer() {
    let h = conflicting_upload();
    let id = h.upload("/up", "/");
    next_conflict(&h, id).await;

    h.queue.cancel(id);

    h.until_state(id, TransferState::Cancelled).await;
    assert_eq!(h.remote.read("/up/a").unwrap(), b"old");
}

#[tokio::test]
async fn a_failed_transfer_says_why_and_a_retry_copies_only_what_is_missing() {
    let h = Harness::new();
    h.local.dir("/up");
    h.local.file("/up/a", "a");
    h.local.file("/up/b", "b");
    h.local.fail_next_read("/up/b");

    let id = h.upload("/up", "/");
    h.until("a failure", |all| {
        matches!(all[0].state, TransferState::Failed { .. })
    })
    .await;
    let TransferState::Failed { message } = h.transfer(id).state else {
        unreachable!()
    };
    assert!(message.contains("read failed"), "{message}");
    assert_eq!(h.remote.read("/up/a").unwrap(), b"a");
    // Were `a` copied again, it would now conflict with the first copy.
    h.queue.retry(id);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/up/b").unwrap(), b"b");
    let t = h.transfer(id);
    assert_eq!((t.files_done, t.files_total, t.bytes_done), (2, 2, 2));
}

#[tokio::test]
async fn a_cancelled_transfer_can_be_retried() {
    let h = conflicting_upload();
    let id = h.upload("/up", "/");
    next_conflict(&h, id).await;
    h.queue.cancel(id);
    h.until_state(id, TransferState::Cancelled).await;

    h.queue.retry(id);
    next_conflict(&h, id).await;
    h.queue.answer(id, ConflictAnswer::OverwriteAll);

    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.remote.read("/up/c").unwrap(), b"new");
}

#[tokio::test]
async fn failing_to_open_the_remote_side_fails_the_transfer() {
    let h = Harness::new();
    h.local.file("/a", "a");
    let opener: OpenRemote = Arc::new(|| Box::pin(async { Err(FsError::NotConnected) }));

    let id = h.queue.upload(opener, PathBuf::from("/a"), "/".into());

    h.until_state(
        id,
        TransferState::Failed {
            message: "not connected".into(),
        },
    )
    .await;
}

#[tokio::test]
async fn progress_is_reported_in_order_and_throttled() {
    let h = Harness::new();
    // 4 MiB in 4 KiB reads: a thousand chunks.
    h.local.file("/big", vec![1; 4 << 20]);

    let id = h.upload("/big", "/");
    h.until_state(id, TransferState::Done).await;

    let events = h.events_for(id);
    let states: Vec<_> = events.iter().map(|t| t.state.clone()).collect();
    assert_eq!(states.first(), Some(&TransferState::Queued));
    assert_eq!(states.last(), Some(&TransferState::Done));
    let bytes: Vec<_> = events.iter().map(|t| t.bytes_done).collect();
    assert!(bytes.windows(2).all(|w| w[0] <= w[1]), "{bytes:?}");
    assert_eq!(events.last().unwrap().bytes_done, 4 << 20);
    assert!(events.len() < 50, "{} events", events.len());
}

#[tokio::test]
async fn finished_transfers_can_be_removed_but_running_ones_stay() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    h.local.file("/a", "a");
    h.local.file("/b", "b");
    let a = h.upload("/a", "/");
    gate.add_permits(1);
    h.until_state(a, TransferState::Done).await;
    let b = h.upload("/b", "/");

    h.queue.remove(&[a, b]);

    let left: Vec<_> = h.queue.list().iter().map(|t| t.id).collect();
    assert_eq!(left, [b]);
    gate.add_permits(1);
    h.until_settled().await;
}

// ---------------------------------------------------------------------------
// Calculating and stalled.

fn states_of(h: &Harness, id: sshastra_core::files::TransferId) -> Vec<TransferState> {
    let mut states: Vec<TransferState> = Vec::new();
    for t in h.events_for(id) {
        if states.last() != Some(&t.state) {
            states.push(t.state);
        }
    }
    states
}

#[tokio::test(start_paused = true)]
async fn a_folder_is_calculating_with_the_files_found_until_its_walk_ends() {
    let h = Harness::new();
    h.local.dir("/up");
    h.local.dir("/up/sub");
    for name in ["a", "b", "c", "sub/d"] {
        h.local.file(&format!("/up/{name}"), name);
    }
    let gate = Arc::new(Semaphore::new(0));
    *h.local.list_gate.lock().unwrap() = Some(gate.clone());

    let id = h.upload("/up", "/");
    h.until_state(id, TransferState::Calculating { files: 0 })
        .await;
    gate.add_permits(1);
    h.until_state(id, TransferState::Calculating { files: 3 })
        .await;
    gate.add_permits(100);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(
        states_of(&h, id),
        [
            TransferState::Queued,
            TransferState::Running,
            TransferState::Calculating { files: 0 },
            // Later finds within the progress interval are not shown.
            TransferState::Calculating { files: 3 },
            TransferState::Running,
            TransferState::Done,
        ]
    );
    let done = h.transfer(id);
    assert_eq!((done.files_done, done.files_total), (4, 4));
    assert_eq!(h.remote.read("/up/sub/d"), Some(b"sub/d".to_vec()));
}

fn project_with_dependencies(fs: &MemoryFs) {
    fs.dir("/up");
    fs.file("/up/a.txt", "a");
    fs.dir("/up/src");
    fs.file("/up/src/b.txt", "b");
    fs.file("/up/src/debug.log", "log");
    fs.dir("/up/node_modules");
    fs.dir("/up/node_modules/pkg");
    fs.file("/up/node_modules/pkg/index.js", "js");
    fs.dir("/up/.git");
    fs.file("/up/.git/HEAD", "ref");
}

#[tokio::test]
async fn an_upload_neither_walks_nor_counts_nor_copies_excluded_entries() {
    let h = Harness::new();
    project_with_dependencies(&h.local);
    h.queue
        .set_upload_exclude(&["node_modules".to_owned(), "*.log".to_owned()]);

    let id = h.upload("/up", "/");
    h.until_state(id, TransferState::Done).await;

    let t = h.transfer(id);
    // The patterns replace the defaults, so `.git` is copied this time.
    assert_eq!(t.excluded, 2);
    assert_eq!((t.files_done, t.files_total), (3, 3));
    assert_eq!((t.bytes_done, t.bytes_total), (5, 5));
    assert!(h
        .events_for(id)
        .iter()
        .all(|t| !matches!(t.state, TransferState::Calculating { files } if files > 3)));
    // Never the excluded `node_modules`.
    assert_eq!(h.local.calls("list_dir"), 3);
    assert_eq!(
        h.remote.tree("/up"),
        vec![
            (".git".into(), Node::Dir),
            (".git/HEAD".into(), Node::File(b"ref".to_vec(), 0o644)),
            ("a.txt".into(), Node::File(b"a".to_vec(), 0o644)),
            ("src".into(), Node::Dir),
            ("src/b.txt".into(), Node::File(b"b".to_vec(), 0o644)),
        ]
    );
}

#[tokio::test]
async fn by_default_an_upload_skips_version_control_and_dependency_folders() {
    let h = Harness::new();
    project_with_dependencies(&h.local);
    let id = h.upload("/up", "/");
    h.until_state(id, TransferState::Done).await;
    let t = h.transfer(id);
    assert_eq!(t.excluded, 2);
    assert_eq!(t.files_total, 3);
    assert!(h.remote.read("/up/.git/HEAD").is_none());
    assert!(h.remote.read("/up/node_modules/pkg/index.js").is_none());
    assert_eq!(h.remote.read("/up/src/debug.log"), Some(b"log".to_vec()));
}

#[tokio::test]
async fn with_no_patterns_an_upload_copies_everything() {
    let h = Harness::new();
    project_with_dependencies(&h.local);
    h.queue.set_upload_exclude(&[]);
    let id = h.upload("/up", "/");
    h.until_state(id, TransferState::Done).await;
    let t = h.transfer(id);
    assert_eq!((t.excluded, t.files_total), (0, 5));
    assert_eq!(h.remote.tree("/up"), h.local.tree("/up"));
}

#[tokio::test]
async fn a_download_copies_what_upload_patterns_exclude() {
    let h = Harness::new();
    project_with_dependencies(&h.remote);
    h.local.dir("/dl");
    let id = h.download("/up", "/dl");
    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.transfer(id).excluded, 0);
    assert_eq!(h.local.tree("/dl/up"), h.remote.tree("/up"));
}

#[tokio::test]
async fn excluded_entries_never_enter_a_packed_upload() {
    let h = Harness::new();
    let placed = Arc::new(Notify::new());
    placed.notify_one();
    *h.remote.packed_publish.lock().unwrap() = Some(placed);
    h.local.dir("/many");
    for i in 0..40 {
        h.local.file(&format!("/many/{i}"), vec![7; 10]);
    }
    h.local.dir("/many/node_modules");
    for i in 0..40 {
        h.local
            .file(&format!("/many/node_modules/{i}"), vec![9; 1000]);
    }

    let id = h.upload("/many", "/");
    h.until_state(id, TransferState::Done).await;
    let t = h.transfer(id);
    assert_eq!((t.files_done, t.files_total, t.excluded), (40, 40, 1));
    assert_eq!(h.local.read_bytes.load(Ordering::SeqCst), 400);
}

#[test]
fn upload_exclude_patterns_default_to_version_control_and_dependency_folders() {
    let settings: TransferSettings = serde_json::from_str("{}").unwrap();
    assert!(settings.upload_exclude.contains(&".git".to_owned()));
    assert!(settings.upload_exclude.contains(&"node_modules".to_owned()));
    let none: TransferSettings = serde_json::from_str(r#"{"uploadExclude":[]}"#).unwrap();
    assert!(none.upload_exclude.is_empty());
}

#[tokio::test]
async fn a_single_file_is_never_calculating() {
    let h = Harness::new();
    h.local.file("/one", "one");
    let id = h.upload("/one", "/");
    h.until_state(id, TransferState::Done).await;
    assert_eq!(
        states_of(&h, id),
        [
            TransferState::Queued,
            TransferState::Running,
            TransferState::Done
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn a_transfer_without_bytes_for_a_while_is_stalled_until_bytes_flow_again() {
    let h = Harness::new();
    let gate = Arc::new(Notify::new());
    *h.local.pause_after_first.lock().unwrap() = Some(gate.clone());
    let bytes: Vec<_> = (0..400_000).map(|i| (i % 251) as u8).collect();
    h.local.file("/big", bytes.clone());

    let id = h.upload("/big", "/");
    h.until("the first bytes", |all| all[0].bytes_done > 0)
        .await;
    tokio::time::sleep(STALL_AFTER - Duration::from_secs(1)).await;
    assert_eq!(h.transfer(id).state, TransferState::Running);
    h.until_for("a stall", STALL_AFTER, |all| {
        all[0].state == TransferState::Stalled
    })
    .await;

    gate.notify_one();
    h.until_state(id, TransferState::Done).await;
    assert_eq!(
        states_of(&h, id),
        [
            TransferState::Queued,
            TransferState::Running,
            TransferState::Stalled,
            TransferState::Running,
            TransferState::Done,
        ]
    );
    assert_eq!(h.remote.read("/big"), Some(bytes));
}

#[tokio::test(start_paused = true)]
async fn retrying_a_stalled_transfer_starts_it_again_from_its_staged_bytes() {
    let h = Harness::new();
    let bytes: Vec<_> = (0..400_000).map(|i| (i % 251) as u8).collect();
    let offset = 128 * 1024;
    h.local.file("/big", bytes.clone());
    h.local.break_reads("/big", Break::StallAfter(offset));

    let id = h.upload("/big", "/");
    h.until_for("a stall", 2 * STALL_AFTER, |all| {
        all[0].state == TransferState::Stalled
    })
    .await;
    h.local.break_reads.lock().unwrap().clear();
    let read_before = h.local.read_bytes.load(Ordering::SeqCst);
    h.queue.retry(id);
    h.until_state(id, TransferState::Done).await;

    assert_eq!(h.remote.read("/big"), Some(bytes));
    // Only what was not staged yet is read again.
    let read_again = h.local.read_bytes.load(Ordering::SeqCst) - read_before;
    assert!(
        read_again <= 400_000 - offset as usize + 64 * 1024,
        "{read_again}"
    );
    let states = states_of(&h, id);
    assert_eq!(
        states[states.len() - 4..],
        [
            TransferState::Stalled,
            TransferState::Queued,
            TransferState::Running,
            TransferState::Done
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn waiting_for_an_answer_or_for_another_transfers_question_is_not_a_stall() {
    let h = conflicting_upload();
    h.local.dir("/other");
    h.remote.dir("/other");
    h.local.file("/other/x", "new");
    h.remote.file("/other/x", "old");
    // One batch, so the answer to all reaches the second too.
    let batch = h.queue.batch();

    let first = batch.upload(h.opener(), PathBuf::from("/up"), "/".into());
    next_conflict(&h, first).await;
    let second = batch.upload(h.opener(), PathBuf::from("/other"), "/".into());
    tokio::time::sleep(3 * STALL_AFTER).await;
    assert!(matches!(
        h.transfer(first).state,
        TransferState::Conflict { .. }
    ));
    assert_eq!(h.transfer(second).state, TransferState::Running);

    h.queue.answer(first, ConflictAnswer::OverwriteAll);
    h.until_settled().await;
    for id in [first, second] {
        assert!(!states_of(&h, id).contains(&TransferState::Stalled));
        assert_eq!(h.transfer(id).state, TransferState::Done);
    }
}

#[tokio::test(start_paused = true)]
async fn a_packed_upload_waiting_for_the_host_to_unpack_is_not_a_stall() {
    let h = Harness::new();
    let placed = Arc::new(Notify::new());
    *h.remote.packed_publish.lock().unwrap() = Some(placed.clone());
    h.local.dir("/many");
    for i in 0..40 {
        h.local.file(&format!("/many/{i}"), "x");
    }

    let id = h.upload("/many", "/");
    h.until("the archive to be sent", |all| all[0].bytes_done == 40)
        .await;
    tokio::time::sleep(3 * STALL_AFTER).await;
    assert_eq!(h.transfer(id).state, TransferState::Running);

    placed.notify_one();
    h.until_state(id, TransferState::Done).await;
    assert!(!states_of(&h, id).contains(&TransferState::Stalled));
    assert_eq!(h.transfer(id).files_done, 40);
}

/// The queued transfers in the order the list shows them: by `queue_order`.
fn queued_names(h: &Harness) -> Vec<String> {
    let mut queued: Vec<_> = h
        .queue
        .list()
        .into_iter()
        .filter(|t| t.state == TransferState::Queued)
        .collect();
    queued.sort_by_key(|t| t.queue_order);
    queued.into_iter().map(|t| t.name).collect()
}

#[tokio::test]
async fn queued_transfers_start_in_the_order_they_were_moved_to() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    h.queue.set_concurrency(1);
    let ids: Vec<_> = (0..5)
        .map(|i| {
            h.local.file(&format!("/f{i}"), "x");
            h.upload(&format!("/f{i}"), "/")
        })
        .collect();
    h.until("the first to start", |_| {
        h.local.reading.load(Ordering::SeqCst) == 1
    })
    .await;
    assert_eq!(queued_names(&h), ["f1", "f2", "f3", "f4"]);

    h.queue.move_queued(ids[4], QueueMove::First);
    h.queue.move_queued(ids[1], QueueMove::Last);
    h.queue.move_queued(ids[3], QueueMove::Up);
    h.queue.move_queued(ids[4], QueueMove::Down);
    // Neither the first queued one moving up, nor the running one, changes anything.
    h.queue.move_queued(ids[3], QueueMove::Up);
    h.queue.move_queued(ids[0], QueueMove::Last);
    assert_eq!(queued_names(&h), ["f3", "f4", "f2", "f1"]);
    assert!(h
        .queue
        .list()
        .iter()
        .all(|t| (t.state == TransferState::Queued) == t.queue_order.is_some()));

    gate.add_permits(100);
    h.until_settled().await;
    let started: Vec<_> = h
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|t| t.state == TransferState::Running && t.bytes_done == 0)
        .map(|t| t.name.clone())
        .fold(Vec::new(), |mut names, name| {
            if !names.contains(&name) {
                names.push(name);
            }
            names
        });
    assert_eq!(started, ["f0", "f3", "f4", "f2", "f1"]);
    for name in ["f0", "f1", "f2", "f3", "f4"] {
        assert_eq!(h.remote.read(&format!("/{name}")), Some(b"x".to_vec()));
    }
}

/// Records each action the queue hands over once every transfer is finished.
fn record_after_queue(h: &Harness) -> Arc<Mutex<Vec<AfterQueue>>> {
    let ran: Arc<Mutex<Vec<AfterQueue>>> = Arc::default();
    let sink = Arc::clone(&ran);
    h.queue
        .on_after_queue(move |action| sink.lock().unwrap().push(action));
    ran
}

#[tokio::test]
async fn the_action_after_the_queue_runs_once_when_every_transfer_is_finished_then_resets() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    h.queue.set_concurrency(1);
    let ran = record_after_queue(&h);
    // Nothing to wait for: the action is not taken.
    assert_eq!(h.queue.set_after_queue(Some(AfterQueue::Quit)), None);
    assert_eq!(h.queue.after_queue(), None);

    h.local.file("/a", "x");
    h.local.file("/b", "x");
    let a = h.upload("/a", "/");
    let b = h.upload("/b", "/");
    assert_eq!(
        h.queue.set_after_queue(Some(AfterQueue::Notify)),
        Some(AfterQueue::Notify)
    );
    h.queue.pause(b);
    gate.add_permits(100);
    h.until_state(a, TransferState::Done).await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    // A paused transfer is not finished.
    assert!(ran.lock().unwrap().is_empty());
    assert_eq!(h.queue.after_queue(), Some(AfterQueue::Notify));

    h.queue.cancel(b);
    h.until("the action to run", |_| !ran.lock().unwrap().is_empty())
        .await;
    assert_eq!(*ran.lock().unwrap(), [AfterQueue::Notify]);
    assert_eq!(h.queue.after_queue(), None);

    // One-shot: the next transfers finishing run nothing.
    h.local.file("/c", "x");
    h.upload("/c", "/");
    h.until_settled().await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(*ran.lock().unwrap(), [AfterQueue::Notify]);
}

#[tokio::test]
async fn clearing_the_action_after_the_queue_runs_nothing() {
    let (local, gate) = MemoryFs::gated();
    let h = Harness::with(local, MemoryFs::new());
    let ran = record_after_queue(&h);
    h.local.file("/a", "x");
    h.upload("/a", "/");
    h.queue.set_after_queue(Some(AfterQueue::Quit));
    assert_eq!(h.queue.set_after_queue(None), None);
    gate.add_permits(100);
    h.until_settled().await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(ran.lock().unwrap().is_empty());
}

// ---------------------------------------------------------------------------
// Speed limit.

const KIB: u64 = 1024;

#[tokio::test(start_paused = true)]
async fn running_transfers_share_the_speed_limit() {
    let h = Harness::new();
    h.queue.set_speed_limit(64 * KIB);
    h.local.dir("/up");
    h.remote.dir("/down");
    let mut ids = Vec::new();
    for i in 0..2 {
        h.local
            .file(&format!("/up/{i}"), vec![i as u8; 100 * KIB as usize]);
        ids.push(h.upload(&format!("/up/{i}"), "/"));
    }
    h.remote.file("/down/2", vec![2; 100 * KIB as usize]);
    ids.push(h.download("/down/2", "/"));

    let started = tokio::time::Instant::now();
    h.until_for("the limited transfers", Duration::from_secs(60), |all| {
        all.iter().all(|t| t.state == TransferState::Done)
    })
    .await;
    // 300 KiB through a shared 64 KiB/s cannot take less than 300 / 64 s.
    assert!(
        started.elapsed() >= Duration::from_secs_f64(300.0 / 64.0),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(h.remote.read("/1"), Some(vec![1; 100 * KIB as usize]));
    assert_eq!(h.local.read("/2"), Some(vec![2; 100 * KIB as usize]));
    for id in ids {
        assert!(!states_of(&h, id).contains(&TransferState::Stalled));
    }
}

#[tokio::test(start_paused = true)]
async fn a_folders_files_in_flight_together_share_the_speed_limit() {
    let h = Harness::new();
    h.queue.set_concurrency(4);
    h.queue.set_speed_limit(32 * KIB);
    h.local.dir("/site");
    for i in 0..4 {
        h.local
            .file(&format!("/site/{i}"), vec![i as u8; 40 * KIB as usize]);
    }

    let started = tokio::time::Instant::now();
    let id = h.upload("/site", "/");
    h.until_for("the folder", Duration::from_secs(60), |all| {
        all[0].state == TransferState::Done
    })
    .await;
    assert!(started.elapsed() >= Duration::from_secs(160 / 32));
    assert_eq!(h.remote.tree("/site"), h.local.tree("/site"));
    assert_eq!(h.transfer(id).bytes_done, 160 * KIB);
}

#[tokio::test(start_paused = true)]
async fn a_packed_upload_keeps_to_the_speed_limit() {
    let h = Harness::new();
    let placed = Arc::new(Notify::new());
    placed.notify_one();
    *h.remote.packed_publish.lock().unwrap() = Some(placed);
    h.queue.set_speed_limit(16 * KIB);
    h.local.dir("/many");
    for i in 0..40 {
        h.local
            .file(&format!("/many/{i}"), vec![7; 2 * KIB as usize]);
    }

    let started = tokio::time::Instant::now();
    let id = h.upload("/many", "/");
    h.until_for("the archive", Duration::from_secs(60), |all| {
        all[0].state == TransferState::Done
    })
    .await;
    // 80 KiB of file contents at 16 KiB/s.
    assert!(
        started.elapsed() >= Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(h.transfer(id).files_done, 40);
}

#[tokio::test(start_paused = true)]
async fn changing_the_speed_limit_applies_to_running_transfers_at_once() {
    let h = Harness::new();
    h.queue.set_speed_limit(4 * KIB);
    h.local.file("/big", vec![3; 1024 * KIB as usize]);

    let id = h.upload("/big", "/");
    h.until("bytes to move", |all| all[0].bytes_done > 0).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    // At 4 KiB/s this would take over four minutes.
    let raised = tokio::time::Instant::now();
    h.queue.set_speed_limit(1024 * KIB);
    h.until_for("the raised limit", Duration::from_secs(5), |all| {
        all[0].state == TransferState::Done
    })
    .await;
    assert!(
        raised.elapsed() < Duration::from_secs(3),
        "{:?}",
        raised.elapsed()
    );

    // A lowered limit holds the next transfer back; turning it off frees it.
    h.local.file("/big2", vec![4; 1024 * KIB as usize]);
    h.queue.set_speed_limit(0);
    let second = h.upload("/big2", "/");
    h.queue.set_speed_limit(4 * KIB);
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert!(
        h.transfer(second).bytes_done <= 48 * KIB,
        "{}",
        h.transfer(second).bytes_done
    );
    h.queue.set_speed_limit(0);
    h.until_state(second, TransferState::Done).await;
    assert_eq!(h.remote.read("/big2"), Some(vec![4; 1024 * KIB as usize]));
    assert!(!states_of(&h, id).contains(&TransferState::Stalled));
}

#[tokio::test(start_paused = true)]
async fn a_transfer_held_back_by_a_low_speed_limit_is_not_stalled() {
    let h = Harness::new();
    h.queue.set_concurrency(10);
    h.queue.set_speed_limit(KIB);
    let ids: Vec<_> = (0..10)
        .map(|i| {
            h.local.file(&format!("/f{i}"), vec![1; 16 * KIB as usize]);
            h.upload(&format!("/f{i}"), "/")
        })
        .collect();
    tokio::time::sleep(3 * STALL_AFTER).await;
    for id in &ids {
        assert_eq!(h.transfer(*id).state, TransferState::Running);
    }
    h.queue.set_speed_limit(0);
    h.until_settled().await;
    for id in ids {
        assert!(!states_of(&h, id).contains(&TransferState::Stalled));
    }
}

// ---------------------------------------------------------------------------
// Sync from a folder comparison.

#[tokio::test]
async fn a_batch_with_a_standing_answer_settles_its_conflicts_whatever_the_default() {
    let h = conflicting_upload();
    h.queue.set_conflict_default(Some(ConflictAction::Skip));
    let batch = h.queue.batch_answering(ConflictAction::Overwrite);
    let id = batch.upload(h.opener(), PathBuf::from("/up"), "/".to_owned());
    h.until_state(id, TransferState::Done).await;
    for name in ["a", "b", "c"] {
        assert_eq!(
            h.remote.read(&format!("/up/{name}")).as_deref(),
            Some(b"new".as_slice())
        );
    }
    // Another batch keeps to the default.
    h.local.file("/up/a", "newer");
    let id = h.upload("/up", "/");
    h.until_state(id, TransferState::Done).await;
    assert_eq!(h.remote.read("/up/a").as_deref(), Some(b"new".as_slice()));
}

fn timed(fs: &MemoryFs, path: &str, data: &str, modified: u64) {
    fs.file(path, data);
    fs.touch(path, modified);
}

/// Two folders, `/l` and `/r`, with one entry of each kind of difference.
fn folders_to_sync() -> Harness {
    let h = Harness::new();
    let (l, r) = (&h.local, &h.remote);
    l.dir("/l");
    r.dir("/r");
    timed(l, "/l/same", "aaa", 10);
    timed(r, "/r/same", "aaa", 10);
    // Newer here.
    timed(l, "/l/changed", "new!", 20);
    timed(r, "/r/changed", "old", 10);
    // Newer on the Host.
    timed(l, "/l/stale", "old", 5);
    timed(r, "/r/stale", "newer", 15);
    timed(l, "/l/mine", "m", 1);
    l.dir("/l/mine_dir");
    timed(l, "/l/mine_dir/x", "x", 1);
    timed(r, "/r/theirs", "t", 1);
    r.dir("/r/theirs_dir");
    timed(r, "/r/theirs_dir/y", "y", 1);
    timed(l, "/l/kind", "file", 1);
    r.dir("/r/kind");
    // Sizes differ, times the same: neither is newer.
    timed(l, "/l/tie", "1", 7);
    timed(r, "/r/tie", "22", 7);
    // Never checked.
    timed(l, "/l/unchecked", "u", 30);
    timed(r, "/r/unchecked", "uu", 3);
    h
}

async fn compare_synced(h: &Harness) -> sshastra_core::files::FolderComparison {
    let (_keep, cancelled) = tokio::sync::oneshot::channel();
    sshastra_core::files::compare_folders(
        &*h.local as &dyn LocalFs,
        Path::new("/l"),
        &*h.remote as &dyn RemoteFs,
        "/r",
        &sshastra_core::files::ExcludeRules::default(),
        cancelled,
        &|_| {},
    )
    .await
    .unwrap()
    .unwrap()
}

/// Syncs every entry of a fresh comparison but `unchecked`, then waits for the queue.
async fn sync_all_but_unchecked(
    h: &Harness,
    direction: sshastra_core::files::SyncDirection,
    delete: bool,
) -> sshastra_core::files::SyncReport {
    let entries: Vec<_> = compare_synced(h)
        .await
        .entries
        .into_iter()
        .filter(|entry| entry.path != "unchecked")
        .collect();
    let report = sshastra_core::files::sync_folders(
        &h.queue,
        remote_endpoint(&h.remote, "host", "Host"),
        Path::new("/l"),
        "/r",
        &*h.local as &dyn RemoteFs,
        &entries,
        direction,
        delete,
    )
    .await
    .unwrap();
    h.until_settled().await;
    report
}

fn differences_after(
    comparison: &sshastra_core::files::FolderComparison,
) -> Vec<(String, sshastra_core::files::Difference)> {
    comparison
        .entries
        .iter()
        .map(|entry| (entry.path.clone(), entry.difference))
        .collect()
}

fn left_after(
    report: &sshastra_core::files::SyncReport,
) -> Vec<(&str, sshastra_core::files::SyncLeft)> {
    report
        .left
        .iter()
        .map(|left| (left.path.as_str(), left.reason))
        .collect()
}

#[tokio::test]
async fn syncing_up_makes_the_host_folder_match_and_deletes_only_what_was_checked() {
    use sshastra_core::files::{Difference::*, SyncDirection, SyncLeft};
    let h = folders_to_sync();
    let report = sync_all_but_unchecked(&h, SyncDirection::Upload, true).await;

    assert_eq!(report.removed, 2);
    assert!(report.failures.is_empty());
    assert_eq!(
        left_after(&report),
        vec![("kind", SyncLeft::Kind), ("same", SyncLeft::Same)]
    );
    assert_eq!(
        h.remote.read("/r/stale").as_deref(),
        Some(b"old".as_slice())
    );
    assert_eq!(
        h.remote.read("/r/unchecked").as_deref(),
        Some(b"uu".as_slice())
    );
    assert_eq!(
        h.local.read("/l/unchecked").as_deref(),
        Some(b"u".as_slice())
    );
    assert_eq!(h.remote.read("/r/theirs"), None);
    assert!(h.remote.tree("/r/theirs_dir").is_empty());
    assert_eq!(
        differences_after(&compare_synced(&h).await),
        vec![
            ("changed".into(), Same),
            ("kind".into(), Kind),
            ("mine".into(), Same),
            ("mine_dir/x".into(), Same),
            ("same".into(), Same),
            ("stale".into(), Same),
            ("tie".into(), Same),
            ("unchecked".into(), Size),
        ]
    );
}

#[tokio::test]
async fn syncing_down_makes_the_local_folder_match_and_deletes_nothing_by_default() {
    use sshastra_core::files::{Difference::*, SyncDirection, SyncLeft};
    let h = folders_to_sync();
    let report = sync_all_but_unchecked(&h, SyncDirection::Download, false).await;

    assert_eq!(report.removed, 0);
    assert_eq!(
        left_after(&report),
        vec![
            ("kind", SyncLeft::Kind),
            ("mine", SyncLeft::NotDeleted),
            ("mine_dir", SyncLeft::NotDeleted),
            ("same", SyncLeft::Same),
        ]
    );
    assert_eq!(
        h.local.read("/l/changed").as_deref(),
        Some(b"old".as_slice())
    );
    assert_eq!(
        differences_after(&compare_synced(&h).await),
        vec![
            ("changed".into(), Same),
            ("kind".into(), Kind),
            ("mine".into(), LocalOnly),
            ("mine_dir".into(), LocalOnly),
            ("same".into(), Same),
            ("stale".into(), Same),
            ("theirs".into(), Same),
            ("theirs_dir/y".into(), Same),
            ("tie".into(), Same),
            ("unchecked".into(), Size),
        ]
    );
}

#[tokio::test]
async fn syncing_both_ways_copies_the_newer_side_and_leaves_what_it_cannot_tell() {
    use sshastra_core::files::{Difference::*, SyncDirection, SyncLeft};
    let h = folders_to_sync();
    // Delete is ignored both ways: nothing is only on the side that loses.
    let report = sync_all_but_unchecked(&h, SyncDirection::Newer, true).await;

    assert_eq!(report.removed, 0);
    assert_eq!(
        left_after(&report),
        vec![
            ("kind", SyncLeft::Kind),
            ("same", SyncLeft::Same),
            ("tie", SyncLeft::Undecided),
        ]
    );
    assert_eq!(
        h.remote.read("/r/changed").as_deref(),
        Some(b"new!".as_slice())
    );
    assert_eq!(
        h.local.read("/l/stale").as_deref(),
        Some(b"newer".as_slice())
    );
    assert_eq!(
        differences_after(&compare_synced(&h).await),
        vec![
            ("changed".into(), Same),
            ("kind".into(), Kind),
            ("mine".into(), Same),
            ("mine_dir/x".into(), Same),
            ("same".into(), Same),
            ("stale".into(), Same),
            ("theirs".into(), Same),
            ("theirs_dir/y".into(), Same),
            ("tie".into(), Size),
            ("unchecked".into(), Size),
        ]
    );
}

#[tokio::test]
async fn a_sync_refuses_an_entry_path_outside_the_compared_folders() {
    use sshastra_core::files::SyncDirection;
    let h = folders_to_sync();
    let mut entries = compare_synced(&h).await.entries;
    entries[0].path = "../escape".into();
    let result = sshastra_core::files::sync_folders(
        &h.queue,
        remote_endpoint(&h.remote, "host", "Host"),
        Path::new("/l"),
        "/r",
        &*h.local as &dyn RemoteFs,
        &entries,
        SyncDirection::Upload,
        true,
    )
    .await;
    assert!(result.is_err());
    assert!(h.queue.list().is_empty());
}
