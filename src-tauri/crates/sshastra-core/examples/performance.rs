//! Standalone timed runs against the loopback OpenSSH benchmark fixtures.
//! See docs/baseline.md for the Compose setup and command lines.
//!
//! `transfer` times `TransferQueue` and attributes its time to the `RemoteFs`
//! and `LocalFs` calls it makes. `layers` times the layers below it on their
//! own: a bare SSH channel (encryption and channel window), and the SFTP
//! library without the queue's copy loop, staging or publication.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use russh::client::{self, Handle};
use russh::keys::{PublicKey, PublicKeyOrCertificate};
use russh::{cipher, ChannelMsg, Preferred};
use russh_sftp::client::{Config as SftpConfig, SftpSession};
use serde_json::json;
use sshastra_core::files::{
    DiskFs, FileEntry, FileKind, FileReader, FileStat, FileWriter, FsCapabilities, FsResult,
    KeptMetadata, LocalFs, NameSearchMode, NameSearchResult, OpenRemote, PackedKeep, PackedRead,
    PackedWrite, RemoteFs, SftpFs, TransferQueue, TransferState,
};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::{HostKey, KnownHosts};
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter, Secret,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::{mpsc, oneshot, Semaphore};
use tokio::task::JoinSet;

const LARGE_BYTES: usize = 32 * 1024 * 1024;
const SMALL_BYTES: usize = 1024;
const SMALL_FILES: usize = 1000;
/// Files in flight at once in the concurrent small-file runs.
const SMALL_CONCURRENCY: usize = 16;
const HOST_KEY: &str = include_str!("../tests/sshd/ssh_host_ed25519_key.pub");

/// `SSHASTRA_PERF_LARGE_ONLY` set: leave out the small files, for quick
/// repeated runs of the 32 MiB file.
fn large_only() -> bool {
    std::env::var_os("SSHASTRA_PERF_LARGE_ONLY").is_some()
}

struct FixtureLogin(String);

impl Prompter for FixtureLogin {
    fn confirm_host_key(&self, prompt: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async move {
            if prompt.fingerprint == self.0 {
                HostKeyDecision::SaveAndTrust
            } else {
                HostKeyDecision::Reject
            }
        })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new("testpass")) })
    }
}

async fn connect(port: &str, scratch: &Path) -> Arc<dyn RemoteFs> {
    let key = HostKey::from_openssh(HOST_KEY).unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(scratch.join("known_hosts")));
    let host = Host {
        id: HostId::from(port.to_owned()),
        name: "Performance fixture".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: "127.0.0.1".into(),
        port: port.parse().expect("a loopback fixture port"),
        user: "tester".into(),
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
        .connect(&host, Arc::new(FixtureLogin(key.fingerprint())))
        .await
        .expect("connect to the Compose OpenSSH fixture");
    Arc::new(connection.open_sftp().await.expect("open SFTP"))
}

fn median<const N: usize>(mut times: [f64; N]) -> f64 {
    times.sort_by(f64::total_cmp);
    times[N / 2]
}

/// The median time of eleven sequential calls: the round trip a run saw,
/// measured just before it, so a per-file time can be read in round trips.
async fn round_trip_ms<F: std::future::Future<Output = ()>>(mut probe: impl FnMut() -> F) -> f64 {
    let mut samples = [0.0; 11];
    for ms in &mut samples {
        let start = Instant::now();
        probe().await;
        *ms = start.elapsed().as_secs_f64() * 1000.0;
    }
    median(samples)
}

async fn listings(remote: &dyn RemoteFs, link: &str) {
    let mut stat_ms = [0.0; 5];
    for ms in &mut stat_ms {
        let start = Instant::now();
        remote.stat("/srv/files/hello.txt").await.unwrap();
        *ms = start.elapsed().as_secs_f64() * 1000.0;
    }
    println!(
        "{}",
        json!({"sftp_stat": link, "median_ms": median(stat_ms), "samples_ms": stat_ms})
    );

    for (name, path, count) in [
        ("many", "/srv/files/many", 10_000),
        ("regular", "/srv/performance/regular", 1000),
        ("links", "/srv/performance/links", 1000),
    ] {
        let mut samples_ms = [0.0; 5];
        for ms in &mut samples_ms {
            let start = Instant::now();
            let entries = remote.list_dir(path).await.unwrap();
            *ms = start.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(entries.len(), count, "fixture {name}");
            if name == "links" {
                assert!(entries
                    .iter()
                    .all(|entry| entry.link_target == Some(FileKind::File)));
            }
        }
        println!(
            "{}",
            json!({"listing": name, "link": link, "entries": count, "median_ms": median(samples_ms), "samples_ms": samples_ms})
        );
    }
}

fn large_fixture() -> Vec<u8> {
    let mut state = 0xB1A5_7126u32;
    (0..LARGE_BYTES)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect()
}

fn small_fixture(i: usize) -> [u8; SMALL_BYTES] {
    [i as u8; SMALL_BYTES]
}

fn fixture(path: &Path) {
    std::fs::write(path.join("large.bin"), large_fixture()).unwrap();
    std::fs::create_dir(path.join("small")).unwrap();
    for i in 0..SMALL_FILES {
        std::fs::write(path.join(format!("small/{i:04}.bin")), small_fixture(i)).unwrap();
    }
}

/// CPU seconds (user + system) this process has used so far.
#[cfg(unix)]
fn cpu_seconds() -> Option<f64> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
    // SAFETY: getrusage fills the struct it is given and reports failure.
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: initialized by the successful call above.
    let usage = unsafe { usage.assume_init() };
    let seconds = |t: libc::timeval| t.tv_sec as f64 + t.tv_usec as f64 / 1e6;
    Some(seconds(usage.ru_utime) + seconds(usage.ru_stime))
}

#[cfg(not(unix))]
fn cpu_seconds() -> Option<f64> {
    None
}

/// Wall and CPU time of one measured step.
struct Clock {
    start: Instant,
    cpu: Option<f64>,
}

impl Clock {
    fn start() -> Self {
        Self {
            start: Instant::now(),
            cpu: cpu_seconds(),
        }
    }

    /// Seconds elapsed and the process's CPU use as a share of one core.
    fn stop(&self) -> (f64, Option<f64>) {
        let seconds = self.start.elapsed().as_secs_f64();
        let cpu = self
            .cpu
            .zip(cpu_seconds())
            .map(|(before, after)| (after - before) / seconds);
        (seconds, cpu)
    }
}

/// Call counts and the time spent waiting in each kind of file system call.
#[derive(Default)]
struct Ledger(Mutex<BTreeMap<&'static str, (u64, Duration)>>);

impl Ledger {
    fn add(&self, name: &'static str, count: u64, time: Duration) {
        let mut calls = self.0.lock().unwrap();
        let entry = calls.entry(name).or_default();
        entry.0 += count;
        entry.1 += time;
    }

    fn time<'a, T: Send + 'a>(
        &'a self,
        name: &'static str,
        call: BoxFuture<'a, T>,
    ) -> BoxFuture<'a, T> {
        Box::pin(async move {
            let start = Instant::now();
            let result = call.await;
            self.add(name, 1, start.elapsed());
            result
        })
    }

    /// The calls since the last report, per file of `files`.
    fn report(&self, files: usize) -> serde_json::Value {
        let calls = std::mem::take(&mut *self.0.lock().unwrap());
        calls
            .into_iter()
            .map(|(name, (count, time))| {
                let ms = time.as_secs_f64() * 1000.0;
                let value = json!({
                    "calls": count,
                    "total_ms": ms,
                    "per_file_calls": count as f64 / files as f64,
                    "per_file_ms": ms / files as f64,
                });
                (name.to_owned(), value)
            })
            .collect()
    }
}

/// A reader or writer whose time spent waiting (returning `Pending`) goes
/// to a [`Ledger`]: how long the copy loop waited on that side.
struct Timed<T> {
    inner: T,
    ledger: Arc<Ledger>,
    name: &'static str,
    close: &'static str,
    pending: Option<Instant>,
}

impl<T> Timed<T> {
    fn new(inner: T, ledger: &Arc<Ledger>, name: &'static str, close: &'static str) -> Self {
        Self {
            inner,
            ledger: ledger.clone(),
            name,
            close,
            pending: None,
        }
    }

    fn observe<R>(&mut self, name: &'static str, poll: Poll<R>) -> Poll<R> {
        match &poll {
            Poll::Pending => {
                self.pending.get_or_insert_with(Instant::now);
            }
            Poll::Ready(_) => {
                let waited = self.pending.take().map_or(Duration::ZERO, |t| t.elapsed());
                self.ledger.add(name, 1, waited);
            }
        }
        poll
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Timed<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let poll = Pin::new(&mut self.inner).poll_read(cx, buf);
        let name = self.name;
        self.observe(name, poll)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Timed<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let poll = Pin::new(&mut self.inner).poll_write(cx, buf);
        let name = self.name;
        self.observe(name, poll)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let poll = Pin::new(&mut self.inner).poll_shutdown(cx);
        let name = self.close;
        self.observe(name, poll)
    }
}

/// A [`RemoteFs`] that records every call in a [`Ledger`].
struct CountedRemote {
    inner: Arc<dyn RemoteFs>,
    ledger: Arc<Ledger>,
}

impl CountedRemote {
    fn reader<'a>(
        &'a self,
        open: BoxFuture<'a, FsResult<FileReader>>,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        Box::pin(async move {
            let reader = self.ledger.time("remote open read", open).await?;
            let timed = Timed::new(reader, &self.ledger, "remote read", "remote close read");
            Ok(Box::new(timed) as FileReader)
        })
    }

    fn writer<'a>(
        &'a self,
        name: &'static str,
        open: BoxFuture<'a, FsResult<FileWriter>>,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let writer = self.ledger.time(name, open).await?;
            let timed = Timed::new(writer, &self.ledger, "remote write", "remote close write");
            Ok(Box::new(timed) as FileWriter)
        })
    }
}

impl RemoteFs for CountedRemote {
    fn capabilities(&self) -> FsCapabilities {
        self.inner.capabilities()
    }

    fn transfer_namespace(&self) -> Option<&str> {
        self.inner.transfer_namespace()
    }

    fn transfer_connection_lost(&self, error: &io::Error) -> bool {
        self.inner.transfer_connection_lost(error)
    }

    fn open_handle_limit(&self) -> BoxFuture<'_, Option<usize>> {
        self.ledger
            .time("remote open_handle_limit", self.inner.open_handle_limit())
    }

    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        self.ledger.time("remote home", self.inner.home())
    }

    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        self.ledger
            .time("remote canonicalize", self.inner.canonicalize(path))
    }

    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        self.ledger
            .time("remote list_dir", self.inner.list_dir(path))
    }

    fn list_dir_no_follow<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        self.ledger.time(
            "remote list_dir_no_follow",
            self.inner.list_dir_no_follow(path),
        )
    }

    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.ledger.time("remote stat", self.inner.stat(path))
    }

    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        self.ledger.time("remote lstat", self.inner.lstat(path))
    }

    fn folder_size<'a>(
        &'a self,
        path: &'a str,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<u64>>> {
        self.ledger.time(
            "remote folder_size",
            self.inner.folder_size(path, cancelled),
        )
    }

    fn search_names<'a>(
        &'a self,
        path: &'a str,
        query: &'a str,
        mode: NameSearchMode,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<NameSearchResult>>> {
        self.ledger.time(
            "remote search_names",
            self.inner.search_names(path, query, mode, cancelled),
        )
    }

    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("remote create_dir", self.inner.create_dir(path))
    }

    fn create_empty_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.ledger.time(
            "remote create_empty_file",
            self.inner.create_empty_file(path),
        )
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("remote rename", self.inner.rename(from, to))
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("remote remove_file", self.inner.remove_file(path))
    }

    fn packed_available(&self) -> BoxFuture<'_, bool> {
        self.ledger
            .time("remote packed_available", self.inner.packed_available())
    }

    fn read_packed<'a>(
        &'a self,
        root: &'a str,
        members: &'a [String],
    ) -> BoxFuture<'a, FsResult<PackedRead>> {
        self.ledger
            .time("remote read_packed", self.inner.read_packed(root, members))
    }

    fn write_packed<'a>(
        &'a self,
        base: &'a str,
        roots: &'a [String],
        keep: PackedKeep,
    ) -> BoxFuture<'a, FsResult<PackedWrite>> {
        self.ledger.time(
            "remote write_packed",
            self.inner.write_packed(base, roots, keep),
        )
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("remote remove_dir", self.inner.remove_dir(path))
    }

    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        self.ledger.time(
            "remote set_permissions",
            self.inner.set_permissions(path, mode),
        )
    }

    fn set_metadata<'a>(
        &'a self,
        path: &'a str,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("remote set_metadata", self.inner.set_metadata(path, change))
    }

    fn set_ownership<'a>(
        &'a self,
        path: &'a str,
        uid: Option<u32>,
        gid: Option<u32>,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.ledger.time(
            "remote set_ownership",
            self.inner.set_ownership(path, uid, gid),
        )
    }

    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        self.reader(self.inner.open_read_at(path, offset))
    }

    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.writer(
            "remote open_write_at",
            self.inner.open_write_at(path, offset),
        )
    }

    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.writer("remote create_write", self.inner.create_write(path))
    }

    fn create_new<'a>(
        &'a self,
        path: &'a str,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.writer("remote create_new", self.inner.create_new(path, private))
    }

    fn publish_transfer<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.ledger.time(
            "remote publish_transfer",
            self.inner.publish_transfer(from, to, overwrite),
        )
    }

    fn publish_atomic<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
        authorized: &'a (dyn Fn() -> bool + Sync),
    ) -> BoxFuture<'a, FsResult<bool>> {
        self.ledger.time(
            "remote publish_atomic",
            self.inner.publish_atomic(from, to, overwrite, authorized),
        )
    }
}

/// The local disk, recording every call in a [`Ledger`].
struct CountedLocal {
    ledger: Arc<Ledger>,
}

impl CountedLocal {
    fn reader<'a>(
        &'a self,
        open: BoxFuture<'a, FsResult<FileReader>>,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        Box::pin(async move {
            let reader = self.ledger.time("local open read", open).await?;
            let timed = Timed::new(reader, &self.ledger, "local read", "local close read");
            Ok(Box::new(timed) as FileReader)
        })
    }

    fn writer<'a>(
        &'a self,
        name: &'static str,
        open: BoxFuture<'a, FsResult<FileWriter>>,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let writer = self.ledger.time(name, open).await?;
            let timed = Timed::new(writer, &self.ledger, "local write", "local close write");
            Ok(Box::new(timed) as FileWriter)
        })
    }
}

impl LocalFs for CountedLocal {
    fn stat<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileStat>> {
        self.ledger.time("local stat", DiskFs.stat(path))
    }

    fn lstat<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileStat>> {
        self.ledger.time("local lstat", DiskFs.lstat(path))
    }

    fn canonicalize<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<PathBuf>> {
        self.ledger
            .time("local canonicalize", DiskFs.canonicalize(path))
    }

    fn list_dir<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        self.ledger.time("local list_dir", DiskFs.list_dir(path))
    }

    fn open_read_at<'a>(
        &'a self,
        path: &'a Path,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        self.reader(DiskFs.open_read_at(path, offset))
    }

    fn open_write_at<'a>(
        &'a self,
        path: &'a Path,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.writer("local open_write_at", DiskFs.open_write_at(path, offset))
    }

    fn create_write<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.writer("local create_write", DiskFs.create_write(path))
    }

    fn create_new<'a>(
        &'a self,
        path: &'a Path,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.writer("local create_new", DiskFs.create_new(path, private))
    }

    fn publish_transfer<'a>(
        &'a self,
        from: &'a Path,
        to: &'a Path,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.ledger.time(
            "local publish_transfer",
            DiskFs.publish_transfer(from, to, overwrite),
        )
    }

    fn set_permissions<'a>(&'a self, path: &'a Path, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("local set_permissions", DiskFs.set_permissions(path, mode))
    }

    fn set_metadata<'a>(
        &'a self,
        path: &'a Path,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("local set_metadata", DiskFs.set_metadata(path, change))
    }

    fn create_dir<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("local create_dir", DiskFs.create_dir(path))
    }

    fn remove_file<'a>(&'a self, path: &'a Path) -> BoxFuture<'a, FsResult<()>> {
        self.ledger
            .time("local remove_file", DiskFs.remove_file(path))
    }
}

async fn transfers(remote: Arc<dyn RemoteFs>, link: &str, scratch: &Path) {
    let source = scratch.join("source");
    let target = scratch.join(link);
    std::fs::create_dir(&target).unwrap();
    let directory = format!("/home/tester/benchmark-{}", uuid::Uuid::new_v4());
    remote.create_dir(&directory).await.unwrap();
    let ledger = Arc::new(Ledger::default());
    let probe = remote.clone();
    let counted: Arc<dyn RemoteFs> = Arc::new(CountedRemote {
        inner: remote,
        ledger: ledger.clone(),
    });
    let open: OpenRemote = Arc::new(move || {
        let remote = Arc::clone(&counted);
        Box::pin(async move { Ok(remote) })
    });
    let (sent, mut finished) = mpsc::unbounded_channel();
    let local = Arc::new(CountedLocal {
        ledger: ledger.clone(),
    });
    let queue = TransferQueue::new(local, move |transfer| {
        if !matches!(
            transfer.state,
            TransferState::Queued | TransferState::Running
        ) {
            let _ = sent.send((transfer.clone(), Instant::now()));
        }
    });

    // The small folder goes file by file, then packed into a folder of its own.
    let packed_remote = format!("{directory}/packed");
    probe.create_dir(&packed_remote).await.unwrap();
    let packed_local = target.join("packed");
    std::fs::create_dir(&packed_local).unwrap();
    let workloads = [
        ("large.bin", 1, LARGE_BYTES, false),
        ("small", SMALL_FILES, SMALL_BYTES * SMALL_FILES, false),
        ("small", SMALL_FILES, SMALL_BYTES * SMALL_FILES, true),
    ];
    let workloads = &workloads[..if large_only() { 1 } else { 3 }];
    for &(name, files, bytes, packed) in workloads {
        queue.set_pack_folders(packed);
        let (directory, target) = if packed {
            (packed_remote.clone(), packed_local.clone())
        } else {
            (directory.clone(), target.clone())
        };
        for direction in ["upload", "download"] {
            let how = if packed { ", packed" } else { "" };
            eprintln!("Measuring {link} TransferQueue{how} {direction} {name} …");
            let rtt =
                round_trip_ms(|| async { probe.stat(&directory).await.map(drop).unwrap() }).await;
            ledger.report(1);
            let clock = Clock::start();
            let id = if direction == "upload" {
                queue.upload(open.clone(), source.join(name), directory.clone())
            } else {
                queue.download(open.clone(), format!("{directory}/{name}"), target.clone())
            };
            let (transfer, completed) =
                tokio::time::timeout(Duration::from_secs(1800), finished.recv())
                    .await
                    .expect("transfer finished within 30 minutes")
                    .unwrap();
            let (_, cpu) = clock.stop();
            assert_eq!(transfer.id, id);
            assert_eq!(transfer.state, TransferState::Done);
            assert_eq!(transfer.files_done, files as u64);
            assert_eq!(transfer.bytes_done, bytes as u64);
            let seconds = completed.duration_since(clock.start).as_secs_f64();
            println!(
                "{}",
                json!({
                    "transfer": name, "packed": packed, "link": link, "direction": direction,
                    "files": files,
                    "bytes": bytes, "seconds": seconds,
                    "mib_per_second": bytes as f64 / 1048576.0 / seconds,
                    "cpu_share": cpu, "rtt_ms": rtt, "calls": ledger.report(files),
                })
            );
        }
    }

    let small = (0..SMALL_FILES).map(|i| format!("small/{i:04}.bin"));
    for file in std::iter::once("large.bin".to_owned()).chain(small.take(if large_only() {
        0
    } else {
        SMALL_FILES
    })) {
        assert_eq!(
            std::fs::read(source.join(&file)).unwrap(),
            std::fs::read(target.join(&file)).unwrap(),
            "round trip of {file}"
        );
        if file.starts_with("small/") {
            assert_eq!(
                std::fs::read(source.join(&file)).unwrap(),
                std::fs::read(packed_local.join(&file)).unwrap(),
                "packed round trip of {file}"
            );
        }
    }
}

/// Checks the fixture host key; the layer runs bypass `ConnectionManager`.
struct RawClient(PublicKey);

impl client::Handler for RawClient {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(
            matches!(key, PublicKeyOrCertificate::PublicKey { key, .. } if key.key_data() == self.0.key_data()),
        )
    }
}

/// The SSH settings the app uses (`ConnectionManager::client_config`) with
/// one cipher forced, and optionally a larger receive window.
fn raw_config(cipher: cipher::Name, window_size: Option<u32>) -> client::Config {
    let mut config = client::Config {
        preferred: Preferred {
            cipher: Cow::Owned(vec![cipher]),
            ..Preferred::default()
        },
        nodelay: true,
        ..Default::default()
    };
    if let Some(window_size) = window_size {
        config.window_size = window_size;
    }
    config
}

async fn raw_connect(port: &str, config: client::Config) -> Handle<RawClient> {
    let key = PublicKey::from_openssh(HOST_KEY).unwrap();
    let address = ("127.0.0.1", port.parse::<u16>().unwrap());
    let mut handle = client::connect(Arc::new(config), address, RawClient(key))
        .await
        .expect("connect to the fixture");
    let auth = handle
        .authenticate_password("tester", "testpass")
        .await
        .unwrap();
    assert!(auth.success(), "fixture password accepted");
    handle
}

/// Waits for a command's exit status and returns the stdout bytes counted.
async fn finish_exec(channel: &mut russh::Channel<client::Msg>) -> usize {
    let (mut received, mut status) = (0, None);
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } => received += data.len(),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    assert_eq!(status, Some(0), "remote command succeeded");
    received
}

struct Run<'a> {
    layer: &'a str,
    link: &'a str,
    direction: &'a str,
    files: usize,
    bytes: usize,
    rtt_ms: Option<f64>,
}

fn print_layer(run: Run<'_>, clock: &Clock) {
    let (seconds, cpu) = clock.stop();
    let Run {
        layer,
        link,
        direction,
        files,
        bytes,
        rtt_ms,
    } = run;
    println!(
        "{}",
        json!({
            "layer": layer, "link": link, "direction": direction, "files": files,
            "bytes": bytes, "seconds": seconds,
            "mib_per_second": bytes as f64 / 1048576.0 / seconds, "cpu_share": cpu,
            "rtt_ms": rtt_ms,
        })
    );
}

/// A bare exec channel: `cat > /dev/null` and `head -c`, no SFTP.
async fn channel_layer(port: &str, link: &str, layer: &str, config: client::Config, data: &[u8]) {
    let handle = raw_connect(port, config).await;
    eprintln!("Measuring {link} {layer} …");
    let mut channel = handle.channel_open_session().await.unwrap();
    channel.exec(true, "cat > /dev/null").await.unwrap();
    let clock = Clock::start();
    let mut writer = channel.make_writer();
    writer.write_all(data).await.unwrap();
    writer.flush().await.unwrap();
    drop(writer);
    channel.eof().await.unwrap();
    finish_exec(&mut channel).await;
    let run = |direction| Run {
        layer,
        link,
        direction,
        files: 1,
        bytes: data.len(),
        rtt_ms: None,
    };
    print_layer(run("upload"), &clock);

    let mut channel = handle.channel_open_session().await.unwrap();
    let clock = Clock::start();
    channel
        .exec(true, format!("head -c {} /dev/zero", data.len()))
        .await
        .unwrap();
    channel.eof().await.unwrap();
    assert_eq!(finish_exec(&mut channel).await, data.len());
    print_layer(run("download"), &clock);
}

async fn sftp_session(handle: &Handle<RawClient>, config: SftpConfig) -> Arc<SftpSession> {
    let channel = handle.channel_open_session().await.unwrap();
    channel.request_subsystem(true, "sftp").await.unwrap();
    let session = SftpSession::new_with_config(channel.into_stream(), config)
        .await
        .unwrap();
    session.set_timeout(30);
    Arc::new(session)
}

async fn sftp_put(sftp: &SftpSession, path: String, data: &[u8]) {
    let mut file = sftp.create(path).await.unwrap();
    file.write_all(data).await.unwrap();
    file.shutdown().await.unwrap();
}

async fn sftp_get(sftp: &SftpSession, path: String, expected: &[u8]) {
    let mut file = sftp.open(path).await.unwrap();
    let mut data = Vec::with_capacity(expected.len());
    file.read_to_end(&mut data).await.unwrap();
    file.shutdown().await.unwrap();
    assert!(data == expected, "SFTP round trip");
}

/// The SFTP library on its own: one handle per file, no staging or rename.
async fn sftp_layer(
    port: &str,
    link: &str,
    layer: &str,
    (ssh, sftp): (client::Config, SftpConfig),
    large: &[u8],
    small: bool,
) {
    let handle = raw_connect(port, ssh).await;
    let sftp = sftp_session(&handle, sftp).await;
    let directory = format!("/home/tester/layers-{}", uuid::Uuid::new_v4());
    sftp.create_dir(&directory).await.unwrap();

    let rtt = || round_trip_ms(|| async { sftp.metadata(&directory).await.map(drop).unwrap() });
    let run = |layer, direction, files, bytes, rtt_ms| Run {
        layer,
        link,
        direction,
        files,
        bytes,
        rtt_ms: Some(rtt_ms),
    };

    eprintln!("Measuring {link} {layer} …");
    let rtt_ms = rtt().await;
    let clock = Clock::start();
    sftp_put(&sftp, format!("{directory}/large.bin"), large).await;
    print_layer(run(layer, "upload", 1, large.len(), rtt_ms), &clock);
    let rtt_ms = rtt().await;
    let clock = Clock::start();
    sftp_get(&sftp, format!("{directory}/large.bin"), large).await;
    print_layer(run(layer, "download", 1, large.len(), rtt_ms), &clock);
    if !small {
        return;
    }

    let bytes = SMALL_BYTES * SMALL_FILES;
    for concurrency in [1, SMALL_CONCURRENCY] {
        let layer = format!("{layer}, {concurrency} file(s) at a time");
        let folder = format!("{directory}/small-{concurrency}");
        sftp.create_dir(&folder).await.unwrap();
        for direction in ["upload", "download"] {
            let rtt_ms = rtt().await;
            let clock = Clock::start();
            let permits = Arc::new(Semaphore::new(concurrency));
            let mut tasks = JoinSet::new();
            for i in 0..SMALL_FILES {
                let (sftp, permits) = (sftp.clone(), permits.clone());
                let path = format!("{folder}/{i:04}.bin");
                tasks.spawn(async move {
                    let _permit = permits.acquire().await.unwrap();
                    if direction == "upload" {
                        sftp_put(&sftp, path, &small_fixture(i)).await;
                    } else {
                        sftp_get(&sftp, path, &small_fixture(i)).await;
                    }
                });
            }
            while let Some(task) = tasks.join_next().await {
                task.unwrap();
            }
            let run = Run {
                layer: &layer,
                link,
                direction,
                files: SMALL_FILES,
                bytes,
                rtt_ms: Some(rtt_ms),
            };
            print_layer(run, &clock);
        }
    }
}

async fn layers(port: &str, link: &str, large: &[u8]) {
    const BIG_WINDOW: u32 = 16 * 1024 * 1024;
    for (layer, cipher, window) in [
        (
            "SSH channel, chacha20-poly1305",
            cipher::CHACHA20_POLY1305,
            None,
        ),
        ("SSH channel, aes256-gcm", cipher::AES_256_GCM, None),
        (
            "SSH channel, chacha20-poly1305, 16 MiB window",
            cipher::CHACHA20_POLY1305,
            Some(BIG_WINDOW),
        ),
    ] {
        channel_layer(port, link, layer, raw_config(cipher, window), large).await;
    }
    let app = (
        raw_config(cipher::CHACHA20_POLY1305, None),
        SftpFs::session_config(),
    );
    let small = !large_only();
    sftp_layer(port, link, "SFTP library, app settings", app, large, small).await;
    let tuned = SftpConfig {
        max_concurrent_reads: 64,
        max_concurrent_writes: 64,
        max_write_packet_len: 256 * 1024,
        ..SftpConfig::default()
    };
    let tuned = (
        raw_config(cipher::CHACHA20_POLY1305, Some(BIG_WINDOW)),
        tuned,
    );
    let layer = "SFTP library, 64 requests in flight, 256 KiB writes, 16 MiB window";
    sftp_layer(port, link, layer, tuned, large, false).await;
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [phase, plain_port, delayed_port] = args.as_slice() else {
        panic!("usage: performance <all|list|transfer|layers> <plain port|-> <delayed port|->");
    };
    assert!(matches!(
        phase.as_str(),
        "all" | "list" | "transfer" | "layers"
    ));
    let links: Vec<_> = [("plain", plain_port), ("100ms", delayed_port)]
        .into_iter()
        .filter(|(_, port)| *port != "-")
        .collect();
    let scratch = tempfile::tempdir().unwrap();
    let mut remotes = Vec::new();
    for (link, port) in &links {
        remotes.push((*link, connect(port, scratch.path()).await));
    }
    if matches!(phase.as_str(), "all" | "list") {
        for (link, remote) in &remotes {
            listings(&**remote, link).await;
        }
    }
    if matches!(phase.as_str(), "all" | "transfer") {
        let source = scratch.path().join("source");
        std::fs::create_dir(&source).unwrap();
        fixture(&source);
        for (link, remote) in remotes {
            transfers(remote, link, scratch.path()).await;
        }
    }
    // Not part of `all`, which `pnpm performance` runs; see `pnpm performance:transfers`.
    if phase == "layers" {
        let large = large_fixture();
        for (link, port) in &links {
            layers(port, link, &large).await;
        }
    }
}
