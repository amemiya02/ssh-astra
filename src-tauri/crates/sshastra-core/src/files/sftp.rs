//! [`RemoteFs`] over SFTP subsystem channels on a Host's shared Connection.

use std::collections::VecDeque;
use std::future::Future;
use std::io::SeekFrom;
use std::sync::Arc;
use std::time::Duration;

use russh::ChannelMsg;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::fs::Metadata;
use russh_sftp::client::{Config, RawSftpSession, SftpSession};
use russh_sftp::protocol::{File, FileAttributes, OpenFlags, Packet, StatusCode};
use tokio::io::{AsyncRead, AsyncSeekExt, AsyncWrite};
use tokio::sync::{oneshot, OnceCell};
use tokio::task::JoinSet;

use super::{
    cancellable_scan, join, properties, publish_by_plain_rename, sum_folder, ArchiveTools,
    DiskSpace, FileChecksum, FileEntry, FileKind, FileReader, FileStat, FileWriter, FsCapabilities,
    FsError, FsResult, KeptMetadata, NameMatch, NameSearchMode, NameSearchResult, OwnerNames,
    PackedKeep, PackedRead, PackedWrite, RemoteFs, SftpMux,
};
use crate::agent::{CurrentFile, DirectoryRead, FILE_BYTE_LIMIT, PREVIEW_BYTE_LIMIT};
use crate::ssh::{BoxFuture, Connection, ExecError};

/// Seconds to wait for each SFTP reply; slow links list big directories.
const REQUEST_TIMEOUT_SECS: u64 = 30;
/// How long the server may take to answer the subsystem request.
const SUBSYSTEM_TIMEOUT: Duration = Duration::from_secs(REQUEST_TIMEOUT_SECS);
const POSIX_RENAME: &str = "posix-rename@openssh.com";
const LIMITS: &str = "limits@openssh.com";
const NAME_SEARCH_LIMIT: usize = 1_000;
const SFTP_READ_CHUNK: usize = 32 * 1024;
/// Write requests an upload keeps in flight. Each carries at most 32 KiB, the
/// write size every SFTP server must accept, so 128 of them keep about 4 MiB
/// in flight: more than the 2 MiB channel window of an OpenSSH server, which
/// then sets the pace on a slow link. russh-sftp's default of 16 ran an upload
/// over a 100 ms link at 4 MiB/s, 40% of `scp`.
const WRITES_IN_FLIGHT: usize = 128;

/// A Host's files over SFTP. Keeps its Connection open while it lives;
/// dropping it closes the SFTP channel (not the Connection, which Terminals
/// may still hold).
pub struct SftpFs {
    session: Arc<SftpSession>,
    rename_session: OnceCell<Option<RawSftpSession>>,
    handle_limit: OnceCell<Option<usize>>,
    packed: OnceCell<bool>,
    symlink_order: OnceCell<SymlinkOrder>,
    source: SftpSource,
    connection: Arc<Connection>,
}

/// How a server reads `SSH_FXP_SYMLINK`'s two paths. The protocol draft
/// sends the link's path, then its target; OpenSSH's `sftp-server` (and
/// servers following it) reads them the other way round.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SymlinkOrder {
    /// Link path first, as the draft says.
    LinkFirst,
    /// Target first, as OpenSSH reads them.
    TargetFirst,
}

impl SymlinkOrder {
    /// The order of a server announcing these SFTP extensions: OpenSSH's
    /// (any `@openssh.com` name) take the target first.
    pub fn of_server<'a>(mut extensions: impl Iterator<Item = &'a str>) -> Self {
        if extensions.any(|name| name.ends_with("@openssh.com")) {
            Self::TargetFirst
        } else {
            Self::LinkFirst
        }
    }

    /// The other order.
    pub fn swapped(self) -> Self {
        match self {
            Self::LinkFirst => Self::TargetFirst,
            Self::TargetFirst => Self::LinkFirst,
        }
    }

    /// The paths in the request's order, for russh-sftp's
    /// `symlink(linkpath, targetpath)`, which sends them as named.
    pub fn arguments<'a>(self, target: &'a str, link: &'a str) -> (&'a str, &'a str) {
        match self {
            Self::LinkFirst => (link, target),
            Self::TargetFirst => (target, link),
        }
    }
}

/// Where an [`SftpFs`] gets its SFTP streams: the main session's and those
/// of its scans and extra raw sessions.
#[derive(Clone)]
enum SftpSource {
    /// A new `sftp` subsystem channel on the Connection for each.
    Subsystem,
    /// Virtual streams of the one `sftp-server` running under `sudo`
    /// (Elevated file access, ADR 0005).
    Elevated(Arc<SftpMux>),
}

/// An SFTP byte stream, from either [`SftpSource`].
trait SftpIo: AsyncRead + AsyncWrite + Send + Unpin + 'static {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin + 'static> SftpIo for T {}
type SftpStream = Box<dyn SftpIo>;

impl SftpFs {
    /// The settings of every [`SftpFs`] session.
    pub fn session_config() -> Config {
        Config {
            max_concurrent_writes: WRITES_IN_FLIGHT,
            ..Config::default()
        }
    }

    /// Opens the file promised by a listing. SFTP v3 has no no-follow open flag,
    /// so verify both the open handle and the current path before returning any bytes.
    pub async fn open_regular_read_at(
        &self,
        path: &str,
        offset: u64,
        size: Option<u64>,
        modified: Option<u64>,
    ) -> FsResult<FileReader> {
        let before = self.lstat(path).await?;
        let changed = || FsError::Protocol("The remote file changed during the drag".into());
        if before.kind != FileKind::File
            || size.is_some_and(|size| before.size != size)
            || modified.is_some_and(|time| before.modified != Some(time))
        {
            return Err(changed());
        }

        let file = self.open_file_at(path, offset).await?;
        let opened = file.metadata().await.map_err(|e| self.error(path, e))?;
        if stat(&opened) != before || self.lstat(path).await? != before {
            return Err(changed());
        }
        Ok(Box::new(file))
    }

    async fn open_file_at(
        &self,
        path: &str,
        offset: u64,
    ) -> FsResult<russh_sftp::client::fs::File> {
        let mut file = self
            .session
            .open(path)
            .await
            .map_err(|e| self.error(path, e))?;
        if offset != 0 {
            file.seek(SeekFrom::Start(offset))
                .await
                .map_err(|e| seek_error(path, e))?;
        }
        Ok(file)
    }

    /// Lists one directory on the given Connection, stopping at the Agent access limits.
    pub async fn agent_list(
        connection: &Connection,
        path: &str,
        cancelled: oneshot::Receiver<()>,
    ) -> FsResult<Option<DirectoryRead>> {
        Self::scan(connection, cancelled, |stream| async move {
            let session = raw_session(connection, path, stream).await?;
            Self::list_bounded(&session, path, usize::MAX, |_, _| true).await
        })
        .await
    }

    /// Lists entries in one directory on the Terminal's current transport whose names start with
    /// `prefix` in any case.
    pub async fn completion_paths(
        connection: &Connection,
        directory: &str,
        prefix: &str,
        directories_only: bool,
        cancelled: oneshot::Receiver<()>,
    ) -> FsResult<Option<DirectoryRead>> {
        const MAX_VISITED: usize = 4_096;
        Self::scan(connection, cancelled, |stream| async move {
            let session = raw_session(connection, directory, stream).await?;
            let path = if let Some(relative) = directory.strip_prefix("~/") {
                let home = session
                    .realpath(".")
                    .await
                    .map_err(|e| error(directory, e))?
                    .files
                    .into_iter()
                    .next()
                    .ok_or_else(|| FsError::Protocol("SFTP returned no home path".into()))?
                    .filename;
                join(&home, relative)
            } else {
                directory.to_owned()
            };
            Self::list_bounded(&session, &path, MAX_VISITED, |name, attrs| {
                starts_with_any_case(name, prefix)
                    && (!name.starts_with('.') || prefix.starts_with('.'))
                    && (!directories_only || kind(attrs) == FileKind::Dir)
            })
            .await
        })
        .await
    }

    async fn list_bounded(
        session: &RawSftpSession,
        path: &str,
        visit_limit: usize,
        matches: impl Fn(&str, &FileAttributes) -> bool,
    ) -> FsResult<DirectoryRead> {
        let handle = session
            .opendir(path)
            .await
            .map_err(|e| error(path, e))?
            .handle;
        let mut listing = DirectoryRead::default();
        let mut visited = 0;
        'directory: while let Some(batch) = read_directory_batch(session, path, &handle).await? {
            for File {
                filename: name,
                attrs,
                ..
            } in batch
            {
                if matches!(name.as_str(), "." | "..") {
                    continue;
                }
                validate_name(&name)?;
                if visited == visit_limit {
                    listing.mark_truncated();
                    break 'directory;
                }
                visited += 1;
                if matches(&name, &attrs) && !listing.push(entry(name, &attrs)) {
                    break 'directory;
                }
            }
        }
        session.close(handle).await.map_err(|e| error(path, e))?;
        Ok(listing)
    }

    /// The server's canonical form of `path` (SFTP realpath), `Some(None)` if
    /// it does not exist; `None` if cancelled.
    pub async fn agent_realpath(
        connection: &Connection,
        path: &str,
        cancelled: oneshot::Receiver<()>,
    ) -> FsResult<Option<Option<String>>> {
        Self::scan(connection, cancelled, |stream| async move {
            let session = raw_session(connection, path, stream).await?;
            match session.realpath(path).await {
                Ok(name) => name
                    .files
                    .into_iter()
                    .next()
                    .map(|file| Some(file.filename))
                    .ok_or_else(|| FsError::Protocol("SFTP returned no real path".into())),
                Err(e) => match error(path, e) {
                    FsError::NotFound(_) => Ok(None),
                    other => Err(other),
                },
            }
        })
        .await
    }

    /// Reads a regular file prefix with one extra byte to detect truncation.
    pub async fn agent_read(
        connection: &Connection,
        path: &str,
        cancelled: oneshot::Receiver<()>,
    ) -> FsResult<Option<Vec<u8>>> {
        Self::scan(connection, cancelled, |stream| async move {
            let session = raw_session(connection, path, stream).await?;
            Ok(Self::read_bounded(&session, path, FILE_BYTE_LIMIT, false)
                .await?
                .0
                .unwrap_or_default())
        })
        .await
    }

    /// The whole regular file at a write's destination, for its review; one
    /// over `PREVIEW_BYTE_LIMIT` is reported by size and not read.
    pub async fn agent_read_current(
        connection: &Connection,
        path: &str,
        cancelled: oneshot::Receiver<()>,
    ) -> FsResult<Option<CurrentFile>> {
        let limit = PREVIEW_BYTE_LIMIT as usize;
        Self::scan(connection, cancelled, |stream| async move {
            let session = raw_session(connection, path, stream).await?;
            Ok(
                match Self::read_bounded(&session, path, limit, true).await? {
                    (Some(bytes), _) if bytes.len() <= limit => CurrentFile::Content(bytes),
                    (bytes, size) => CurrentFile::TooLarge {
                        size: size.max(bytes.map_or(0, |bytes| bytes.len() as u64)),
                    },
                },
            )
        })
        .await
    }

    /// At most `limit + 1` bytes (one more shows the file is longer) and the
    /// size the server reports. With `skip_larger`, a file whose reported size
    /// is over `limit` is not read (`None`).
    async fn read_bounded(
        session: &RawSftpSession,
        path: &str,
        limit: usize,
        skip_larger: bool,
    ) -> FsResult<(Option<Vec<u8>>, u64)> {
        let attributes = session.stat(path).await.map_err(|e| error(path, e))?;
        if kind(&attributes.attrs) != FileKind::File {
            return Err(FsError::Protocol("Expected a regular file".into()));
        }
        let handle = session
            .open(path, OpenFlags::READ, FileAttributes::empty())
            .await
            .map_err(|e| error(path, e))?
            .handle;
        let attributes = session.fstat(&handle).await.map_err(|e| error(path, e))?;
        if kind(&attributes.attrs) != FileKind::File {
            return Err(FsError::Protocol("Expected a regular file".into()));
        }
        let size = attributes.attrs.size.unwrap_or(0);
        let mut result = Vec::new();
        if skip_larger && size > limit as u64 {
            session.close(handle).await.map_err(|e| error(path, e))?;
            return Ok((None, size));
        }
        while result.len() <= limit {
            let bytes = (limit + 1 - result.len()).min(SFTP_READ_CHUNK);
            match session
                .read(&handle, result.len() as u64, bytes as u32)
                .await
            {
                Ok(data) if !data.data.is_empty() && data.data.len() <= bytes => {
                    result.extend(data.data)
                }
                Ok(_) => return Err(FsError::Protocol("Invalid SFTP read length".into())),
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => break,
                Err(err) => return Err(error(path, err)),
            }
        }
        session.close(handle).await.map_err(|e| error(path, e))?;
        Ok((Some(result), size))
    }

    async fn scan<T, F>(
        connection: &Connection,
        mut cancelled: oneshot::Receiver<()>,
        run: impl FnOnce(russh::ChannelStream<russh::client::Msg>) -> F,
    ) -> FsResult<Option<T>>
    where
        F: Future<Output = FsResult<T>>,
    {
        if !matches!(
            cancelled.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ) {
            return Ok(None);
        }
        // Each scan owns its channel so cancellation also releases any directory
        // handle on the server. Wait for the SSH channel ID before closing.
        let channel = connection.open_session_channel().await;
        let channel = match channel {
            Ok(channel) => channel,
            Err(_)
                if !matches!(
                    cancelled.try_recv(),
                    Err(oneshot::error::TryRecvError::Empty)
                ) =>
            {
                return Ok(None)
            }
            Err(error) => return Err(connection.sftp_channel_error(error)),
        };
        let mut channel = channel;
        let started = tokio::select! {
            biased;
            _ = &mut cancelled => None,
            result = Self::request_sftp(connection, &mut channel) => Some(result),
        };
        match started {
            Some(Ok(())) => {}
            Some(Err(error)) => {
                let _ = channel.close().await;
                return Err(error);
            }
            None => {
                let _ = channel.close().await;
                return Ok(None);
            }
        }
        cancellable_scan(cancelled, run(channel.into_stream())).await
    }

    pub(crate) async fn start(
        connection: Arc<Connection>,
        mut channel: russh::Channel<russh::client::Msg>,
    ) -> FsResult<Self> {
        Self::request_sftp(&connection, &mut channel).await?;
        Self::from_stream(
            connection,
            Box::new(channel.into_stream()),
            SftpSource::Subsystem,
        )
        .await
    }

    /// An SFTP session as the user `sudo` runs `sftp-server` as, over
    /// `server`. Every stream it needs is one of `server`'s.
    pub(crate) async fn start_elevated(
        connection: Arc<Connection>,
        server: SftpMux,
    ) -> FsResult<Self> {
        let server = Arc::new(server);
        let stream = server.open_stream()?;
        Self::from_stream(connection, Box::new(stream), SftpSource::Elevated(server)).await
    }

    /// Whether this session runs as the user `sudo` runs it as.
    pub fn is_elevated(&self) -> bool {
        matches!(self.source, SftpSource::Elevated(_))
    }

    /// A new SFTP stream from this session's source.
    async fn open_stream(&self) -> FsResult<SftpStream> {
        match &self.source {
            SftpSource::Elevated(server) => Ok(Box::new(server.open_stream()?)),
            SftpSource::Subsystem => {
                let mut channel = self
                    .connection
                    .open_session_channel()
                    .await
                    .map_err(|e| self.connection.sftp_channel_error(e))?;
                Self::request_sftp(&self.connection, &mut channel).await?;
                Ok(Box::new(channel.into_stream()))
            }
        }
    }

    /// Runs a scan on a stream of its own from this session's source.
    async fn scan_here<T, F>(
        &self,
        cancelled: oneshot::Receiver<()>,
        run: impl FnOnce(SftpStream) -> F,
    ) -> FsResult<Option<T>>
    where
        F: Future<Output = FsResult<T>>,
    {
        match &self.source {
            SftpSource::Subsystem => {
                Self::scan(&self.connection, cancelled, |stream| run(Box::new(stream))).await
            }
            SftpSource::Elevated(server) => {
                let stream = server.open_stream()?;
                // Dropping the stream on cancellation drops its replies.
                cancellable_scan(cancelled, run(Box::new(stream))).await
            }
        }
    }

    /// Asks for the `sftp` subsystem and waits for the server's answer: a
    /// refusal is [`FsError::SftpUnavailable`], and only that is.
    async fn request_sftp(
        connection: &Connection,
        channel: &mut russh::Channel<russh::client::Msg>,
    ) -> FsResult<()> {
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| connection.sftp_channel_error(e))?;
        match subsystem_answer(channel, SUBSYSTEM_TIMEOUT).await {
            Err(FsError::Protocol(_)) if connection.is_closed() => Err(FsError::NotConnected),
            answer => answer,
        }
    }

    async fn from_stream(
        connection: Arc<Connection>,
        stream: SftpStream,
        source: SftpSource,
    ) -> FsResult<Self> {
        let session = SftpSession::new_with_config(stream, Self::session_config())
            .await
            .map_err(|e| connection_error(&connection, "", e))?;
        session.set_timeout(REQUEST_TIMEOUT_SECS);
        Ok(Self {
            session: Arc::new(session),
            rename_session: OnceCell::new(),
            handle_limit: OnceCell::new(),
            packed: OnceCell::new(),
            symlink_order: OnceCell::new(),
            source,
            connection,
        })
    }
}

impl SftpFs {
    /// Creates or verifies a private cache directory under the remote home.
    /// Refuses an existing symlink or a directory with broader permissions.
    pub async fn private_home_directory(&self, name: &str) -> FsResult<String> {
        if name.is_empty() || matches!(name, "." | "..") || name.contains(['/', '\\', '\0']) {
            return Err(FsError::InvalidName);
        }
        let path = join(&self.home().await?, name);
        let stat = match self.lstat(&path).await {
            Ok(stat) => stat,
            Err(FsError::NotFound(_)) => {
                let session = self.raw_session().await?;
                session.init().await.map_err(|e| self.error(&path, e))?;
                let attrs = FileAttributes {
                    permissions: Some(0o700),
                    ..Default::default()
                };
                if let Err(error) = session.mkdir(&path, attrs).await {
                    let error = self.unless_taken(&path, self.error(&path, error)).await;
                    if !matches!(error, FsError::AlreadyExists(_)) {
                        return Err(error);
                    }
                }
                self.lstat(&path).await?
            }
            Err(error) => return Err(error),
        };
        if stat.kind != FileKind::Dir || stat.permissions != Some(0o700) {
            return Err(FsError::PermissionDenied(path));
        }
        Ok(path)
    }

    async fn raw_session(&self) -> FsResult<RawSftpSession> {
        let session = RawSftpSession::new(self.open_stream().await?);
        session.set_timeout(REQUEST_TIMEOUT_SECS);
        Ok(session)
    }

    /// The high-level session does not expose extended requests. Open at
    /// most one extra channel on this Connection when an overwrite needs it.
    async fn rename_session(&self) -> FsResult<Option<RawSftpSession>> {
        let session = self.raw_session().await?;
        let version = session.init().await.map_err(|e| self.error("", e))?;
        match version.extensions.get(POSIX_RENAME).map(String::as_str) {
            Some("1") => Ok(Some(session)),
            Some(_) => Err(FsError::Protocol(format!(
                "unsupported version of {POSIX_RENAME}"
            ))),
            None => Ok(None),
        }
    }

    /// The high-level session keeps the server's limits to itself, so ask
    /// on a short-lived channel of our own. `None` if the server does not say.
    async fn query_handle_limit(&self) -> Option<usize> {
        let session = self.raw_session().await.ok()?;
        let limit = async {
            let version = session.init().await.ok()?;
            if version.extensions.get(LIMITS).map(String::as_str) != Some("1") {
                return None;
            }
            let limits = session.limits().await.ok()?;
            usize::try_from(limits.max_open_handles)
                .ok()
                .filter(|&n| n > 0)
        }
        .await;
        let _ = session.close_session();
        limit
    }

    /// The names of `uid` and `gid` through the `users-groups-by-id`
    /// extension; nothing when the server lacks it or cannot answer.
    async fn query_owner_names(
        &self,
        session: &RawSftpSession,
        uid: Option<u32>,
        gid: Option<u32>,
    ) -> OwnerNames {
        let Ok(version) = session.init().await else {
            return OwnerNames::default();
        };
        if version
            .extensions
            .get(properties::USERS_GROUPS_BY_ID)
            .map(String::as_str)
            != Some("1")
        {
            return OwnerNames::default();
        }
        let uids: Vec<u32> = uid.into_iter().collect();
        let gids: Vec<u32> = gid.into_iter().collect();
        let request = properties::ids_request(&uids, &gids);
        let Ok(Packet::ExtendedReply(reply)) = session
            .extended(properties::USERS_GROUPS_BY_ID, request)
            .await
        else {
            return OwnerNames::default();
        };
        let Some((users, groups)) = properties::names_reply(&reply.data) else {
            return OwnerNames::default();
        };
        OwnerNames {
            user: uid.and(users.into_iter().next().flatten()),
            group: gid.and(groups.into_iter().next().flatten()),
        }
    }

    /// How this server reads a symlink request, from the extensions it
    /// announces on a short-lived session; OpenSSH's order if it says none.
    async fn query_symlink_order(&self) -> SymlinkOrder {
        let Ok(session) = self.raw_session().await else {
            return SymlinkOrder::TargetFirst;
        };
        let order = match session.init().await {
            Ok(version) => SymlinkOrder::of_server(version.extensions.keys().map(String::as_str)),
            Err(_) => SymlinkOrder::TargetFirst,
        };
        let _ = session.close_session();
        order
    }

    /// Creates the symlink `link` to `target` sending the paths in `order`
    /// first. When the server read them the other way round, the request
    /// goes again in the other order, so a wrong guess about the server never
    /// leaves a wrong link. The other order is tried only when it cannot make
    /// anything at `target` on a server that reads them as guessed: after a
    /// request that succeeded but left nothing at `link` (it made `target` a
    /// link, which is deleted), or after a refusal while `target` exists (the
    /// server would refuse that path too). Success means a link at `link`.
    pub async fn create_symlink_in_order(
        &self,
        order: SymlinkOrder,
        target: &str,
        link: &str,
    ) -> FsResult<()> {
        if self.session.symlink_metadata(link).await.is_ok() {
            return Err(FsError::AlreadyExists(link.to_owned()));
        }
        let (first, second) = order.arguments(target, link);
        let made = self.session.symlink(first, second).await;
        if made.is_ok() && self.session.symlink_metadata(link).await.is_ok() {
            return Ok(());
        }
        // Read the other way round, a request makes `target` a link to
        // `link`; relative paths are the session's, so from home.
        let wrong = if target.starts_with('/') {
            target.to_owned()
        } else {
            join(&self.canonicalize(".").await?, target)
        };
        match made {
            Ok(()) => self.remove_wrong_link(&wrong, link).await?,
            Err(e) => {
                if self.session.symlink_metadata(link).await.is_ok() {
                    return Err(FsError::AlreadyExists(link.to_owned()));
                }
                if self.session.symlink_metadata(&wrong).await.is_err() {
                    return Err(self.unless_taken(link, self.error(link, e)).await);
                }
            }
        }
        let (first, second) = order.swapped().arguments(target, link);
        if let Err(e) = self.session.symlink(first, second).await {
            return Err(self.unless_taken(link, self.error(link, e)).await);
        }
        if self.session.symlink_metadata(link).await.is_ok() {
            return Ok(());
        }
        self.remove_wrong_link(&wrong, link).await?;
        Err(FsError::Protocol(format!(
            "the server made no symlink at {link}"
        )))
    }

    /// Deletes `wrong` if it is a link to `link`, as a request read the
    /// wrong way round makes.
    async fn remove_wrong_link(&self, wrong: &str, link: &str) -> FsResult<()> {
        if self.session.read_link(wrong).await.ok().as_deref() == Some(link) {
            self.session
                .remove_file(wrong)
                .await
                .map_err(|e| self.error(wrong, e))?;
        }
        Ok(())
    }

    async fn posix_rename(&self, session: &RawSftpSession, from: &str, to: &str) -> FsResult<()> {
        let payload =
            russh_sftp::ser::to_bytes(&(from, to)).map_err(|e| FsError::Protocol(e.to_string()))?;
        let response = session
            .extended(POSIX_RENAME, payload.to_vec())
            .await
            .map_err(|e| self.error(to, e))?;
        match response {
            Packet::Status(status) if status.status_code == StatusCode::Ok => Ok(()),
            Packet::Status(status) => Err(self.error(to, SftpError::Status(status))),
            _ => Err(error(to, SftpError::UnexpectedPacket)),
        }
    }

    fn error(&self, path: &str, error: SftpError) -> FsError {
        connection_error(&self.connection, path, error)
    }

    /// OpenSSH answers a bare "failure" when the target of a mkdir or rename
    /// exists; tell that case apart so the user sees why.
    async fn unless_taken(&self, target: &str, err: FsError) -> FsError {
        if !matches!(err, FsError::Protocol(_)) {
            return err;
        }
        match self.session.symlink_metadata(target).await {
            Ok(_) => FsError::AlreadyExists(target.to_owned()),
            Err(_) => err,
        }
    }
}

impl Drop for SftpFs {
    fn drop(&mut self) {
        // Closes the channel even while a spawned symlink lookup still holds
        // a clone of the session.
        let session = Arc::clone(&self.session);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = session.close().await;
            });
        }
    }
}

impl RemoteFs for SftpFs {
    fn capabilities(&self) -> FsCapabilities {
        if self.is_elevated() {
            // Commands run as the login user, so nothing that runs one.
            FsCapabilities {
                archive: false,
                packed: false,
                ..FsCapabilities::ALL
            }
        } else {
            FsCapabilities::ALL
        }
    }

    fn transfer_namespace(&self) -> Option<&str> {
        Some(self.connection.file_namespace())
    }

    fn transfer_connection_lost(&self, error: &std::io::Error) -> bool {
        error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<SftpError>())
            .is_some_and(|error| connection_was_lost(&self.connection, error))
    }

    fn open_handle_limit(&self) -> BoxFuture<'_, Option<usize>> {
        Box::pin(async move {
            *self
                .handle_limit
                .get_or_init(|| self.query_handle_limit())
                .await
        })
    }

    fn home(&self) -> BoxFuture<'_, FsResult<String>> {
        Box::pin(self.canonicalize("."))
    }

    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move {
            self.session
                .canonicalize(path)
                .await
                .map_err(|e| self.error(path, e))
        })
    }

    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move {
            let mut entries = self.list_dir_no_follow(path).await?;
            let mut links = JoinSet::new();
            for (index, entry) in entries.iter().enumerate() {
                if entry.kind == FileKind::Symlink {
                    // Followed concurrently: a directory may hold many links.
                    let session = Arc::clone(&self.session);
                    let target = join(path, &entry.name);
                    links.spawn(async move { (index, session.metadata(target).await) });
                }
            }
            while let Some(done) = links.join_next().await {
                let Ok((index, target)) = done else { continue };
                // A dangling or unreadable link keeps `link_target: None`.
                entries[index].link_target = match target {
                    Ok(meta) => Some(kind(&meta)),
                    Err(e) if connection_was_lost(&self.connection, &e) => {
                        return Err(FsError::NotConnected);
                    }
                    Err(_) => None,
                };
            }
            Ok(entries)
        })
    }

    fn list_dir_no_follow<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        Box::pin(async move {
            self.session
                .read_dir(path)
                .await
                .map_err(|e| self.error(path, e))?
                .map(|item| {
                    let name = item.file_name();
                    validate_name(&name)?;
                    Ok(entry(name, &item.metadata()))
                })
                .collect()
        })
    }

    fn folder_size<'a>(
        &'a self,
        path: &'a str,
        mut cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<u64>>> {
        Box::pin(async move {
            // Commands run as the login user, so an elevated session walks.
            if !self.is_elevated() {
                tokio::select! {
                    biased;
                    _ = &mut cancelled => return Ok(None),
                    bytes = properties::folder_size_on_host(&self.connection, path) => {
                        if let Some(bytes) = bytes? {
                            return Ok(Some(bytes));
                        }
                    }
                }
            }
            self.scan_here(cancelled, move |stream| async move {
                let source = self.source.clone();
                let scan = Self::from_stream(Arc::clone(&self.connection), stream, source).await?;
                sum_folder(&scan, path).await
            })
            .await
        })
    }

    fn checksum<'a>(
        &'a self,
        path: &'a str,
        mut cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<FileChecksum>>> {
        Box::pin(async move {
            // Commands run as the login user, so an elevated session reads
            // the file through this computer as the user `sudo` runs it as.
            if !self.is_elevated() {
                tokio::select! {
                    biased;
                    _ = &mut cancelled => return Ok(None),
                    sha256 = properties::checksum_on_host(&self.connection, path) => {
                        if let Some(sha256) = sha256? {
                            return Ok(Some(FileChecksum {
                                sha256,
                                computed_by: properties::ComputedBy::Host,
                            }));
                        }
                    }
                }
            }
            cancellable_scan(cancelled, properties::checksum_through(self, path)).await
        })
    }

    fn owner_names(
        &self,
        uid: Option<u32>,
        gid: Option<u32>,
    ) -> BoxFuture<'_, FsResult<OwnerNames>> {
        Box::pin(async move {
            let session = self.raw_session().await?;
            let names = self.query_owner_names(&session, uid, gid).await;
            let _ = session.close_session();
            Ok(names)
        })
    }

    fn disk_space<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Option<DiskSpace>>> {
        Box::pin(async move {
            match self.session.fs_info(path).await {
                Ok(Some(info)) => Ok(Some(DiskSpace::from_blocks(
                    info.fragment_size,
                    info.blocks,
                    info.blocks_avail,
                ))),
                Ok(None) => Ok(None),
                Err(e) if connection_was_lost(&self.connection, &e) => Err(self.error(path, e)),
                // The server has the extension yet cannot say for this path.
                Err(_) => Ok(None),
            }
        })
    }

    fn search_names<'a>(
        &'a self,
        path: &'a str,
        query: &'a str,
        mode: NameSearchMode,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<NameSearchResult>>> {
        Box::pin(self.scan_here(cancelled, move |stream| async move {
            let scan = raw_session(&self.connection, path, stream).await?;
            search_names(&scan, path, query, mode).await
        }))
    }

    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move {
            let meta = self
                .session
                .metadata(path)
                .await
                .map_err(|e| self.error(path, e))?;
            Ok(stat(&meta))
        })
    }

    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>> {
        Box::pin(async move { Ok(Box::new(self.open_file_at(path, offset).await?) as FileReader) })
    }

    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let mut file = self
                .session
                .open_with_flags(path, OpenFlags::WRITE)
                .await
                .map_err(|e| self.error(path, e))?;
            file.seek(SeekFrom::Start(offset))
                .await
                .map_err(|e| seek_error(path, e))?;
            Ok(Box::new(file) as FileWriter)
        })
    }

    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            // Truncates an existing file (and keeps its permissions).
            let file = self
                .session
                .create(path)
                .await
                .map_err(|e| self.error(path, e))?;
            Ok(Box::new(file) as FileWriter)
        })
    }

    fn create_new<'a>(
        &'a self,
        path: &'a str,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        Box::pin(async move {
            let attrs = Metadata {
                permissions: private.then_some(0o600),
                ..Metadata::empty()
            };
            let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
            match self
                .session
                .open_with_flags_and_attributes(path, flags, attrs)
                .await
            {
                Ok(file) => Ok(Box::new(file) as FileWriter),
                Err(e) => Err(self.unless_taken(path, self.error(path, e)).await),
            }
        })
    }

    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>> {
        Box::pin(async move {
            let meta = self
                .session
                .symlink_metadata(path)
                .await
                .map_err(|e| self.error(path, e))?;
            Ok(stat(&meta))
        })
    }

    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            match self.session.create_dir(path).await {
                Ok(()) => Ok(()),
                Err(e) => Err(self.unless_taken(path, self.error(path, e)).await),
            }
        })
    }

    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            // Plain SSH_FXP_RENAME, which OpenSSH refuses over an existing
            // target (unlike the posix-rename extension).
            match self.session.rename(from, to).await {
                Ok(()) => Ok(()),
                Err(e) => Err(self.unless_taken(to, self.error(from, e)).await),
            }
        })
    }

    fn publish_transfer<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            if !overwrite {
                return self.rename(from, to).await;
            }
            let Some(session) = self
                .rename_session
                .get_or_try_init(|| self.rename_session())
                .await?
            else {
                return publish_by_plain_rename(self, from, to, true).await;
            };
            self.posix_rename(session, from, to).await
        })
    }

    fn publish_atomic<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
        authorized: &'a (dyn Fn() -> bool + Sync),
    ) -> BoxFuture<'a, FsResult<bool>> {
        Box::pin(async move {
            if !overwrite {
                if !authorized() {
                    return Ok(false);
                }
                return self.rename(from, to).await.map(|()| true);
            }
            let Some(session) = self
                .rename_session
                .get_or_try_init(|| self.rename_session())
                .await?
            else {
                return Err(FsError::AtomicReplacementUnavailable);
            };
            if !authorized() {
                return Ok(false);
            }
            self.posix_rename(session, from, to).await.map(|()| true)
        })
    }

    fn environment_variable<'a>(
        &'a self,
        name: &'a str,
    ) -> BoxFuture<'a, FsResult<Option<String>>> {
        Box::pin(super::environment::variable(&self.connection, name))
    }

    fn copy_on_host<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        if self.is_elevated() {
            // Commands run as the login user: copy through this computer as
            // the user `sudo` runs the session as.
            return Box::pin(async { Err(FsError::CopyUnavailable) });
        }
        Box::pin(super::host_copy::copy_with_commands(
            &self.connection,
            from,
            to,
        ))
    }

    fn read_link<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move {
            self.session
                .read_link(path)
                .await
                .map_err(|e| self.error(path, e))
        })
    }

    fn create_symlink<'a>(&'a self, target: &'a str, link: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let order = *self
                .symlink_order
                .get_or_init(|| self.query_symlink_order())
                .await;
            self.create_symlink_in_order(order, target, link).await
        })
    }

    fn compress<'a>(
        &'a self,
        directory: &'a str,
        names: &'a [String],
        archive: &'a str,
    ) -> BoxFuture<'a, FsResult<()>> {
        if self.is_elevated() {
            return Box::pin(async { Err(FsError::ArchiveUnavailable) });
        }
        Box::pin(super::archive::compress(
            &self.connection,
            directory,
            names,
            archive,
        ))
    }

    fn archive_tools(&self) -> BoxFuture<'_, FsResult<ArchiveTools>> {
        if self.is_elevated() {
            return Box::pin(async { Err(FsError::ArchiveUnavailable) });
        }
        Box::pin(async move {
            self.connection
                .archive_tools()
                .await
                .copied()
                .map_err(|error| match error {
                    ExecError::TimedOut => FsError::CommandTimedOut,
                    error => FsError::ArchiveFailed(error.to_string()),
                })
        })
    }

    fn extract_archive<'a>(
        &'a self,
        directory: &'a str,
        archive: &'a str,
    ) -> BoxFuture<'a, FsResult<()>> {
        if self.is_elevated() {
            return Box::pin(async { Err(FsError::ArchiveUnavailable) });
        }
        Box::pin(super::archive::extract(
            &self.connection,
            directory,
            archive,
        ))
    }

    fn packed_available(&self) -> BoxFuture<'_, bool> {
        if self.is_elevated() {
            return Box::pin(async { false });
        }
        Box::pin(async move {
            *self
                .packed
                .get_or_init(|| super::packed::available(&self.connection))
                .await
        })
    }

    fn read_packed<'a>(
        &'a self,
        root: &'a str,
        members: &'a [String],
    ) -> BoxFuture<'a, FsResult<PackedRead>> {
        if self.is_elevated() {
            return Box::pin(async { Err(FsError::ArchiveUnavailable) });
        }
        Box::pin(super::packed::read(&self.connection, root, members))
    }

    fn write_packed<'a>(
        &'a self,
        base: &'a str,
        roots: &'a [String],
        keep: PackedKeep,
    ) -> BoxFuture<'a, FsResult<PackedWrite>> {
        if self.is_elevated() {
            return Box::pin(async { Err(FsError::ArchiveUnavailable) });
        }
        Box::pin(super::packed::write(&self.connection, base, roots, keep))
    }

    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            self.session
                .remove_file(path)
                .await
                .map_err(|e| self.error(path, e))
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            self.session
                .remove_dir(path)
                .await
                .map_err(|e| self.error(path, e))
        })
    }

    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let attrs = Metadata {
                permissions: Some(mode & 0o7777),
                ..Metadata::empty()
            };
            self.session
                .set_metadata(path, attrs)
                .await
                .map_err(|e| self.error(path, e))
        })
    }

    fn set_metadata<'a>(
        &'a self,
        path: &'a str,
        change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            // SFTP sets both times at once.
            let times = change
                .modified
                .and_then(|t| u32::try_from(t).ok())
                .map(|mtime| {
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .ok()
                        .and_then(|d| u32::try_from(d.as_secs()).ok())
                        .unwrap_or(mtime);
                    (now, mtime)
                });
            let attrs = Metadata {
                permissions: change.permissions.map(|mode| mode & 0o7777),
                atime: times.map(|(atime, _)| atime),
                mtime: times.map(|(_, mtime)| mtime),
                ..Metadata::empty()
            };
            self.session
                .set_metadata(path, attrs)
                .await
                .map_err(|e| self.error(path, e))
        })
    }

    fn set_ownership<'a>(
        &'a self,
        path: &'a str,
        uid: Option<u32>,
        gid: Option<u32>,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let current = self
                .session
                .symlink_metadata(path)
                .await
                .map_err(|e| self.error(path, e))?;
            if kind(&current) == FileKind::Symlink {
                return Ok(());
            }
            // SFTP v3 encodes UID and GID together, even if only one changes.
            let (Some(uid), Some(gid)) = (uid.or(current.uid), gid.or(current.gid)) else {
                return Err(FsError::OwnershipUnavailable(path.to_owned()));
            };
            if current.uid == Some(uid) && current.gid == Some(gid) {
                return Ok(());
            }
            self.session
                .set_metadata(
                    path,
                    Metadata {
                        uid: Some(uid),
                        gid: Some(gid),
                        ..Metadata::empty()
                    },
                )
                .await
                .map_err(|e| self.error(path, e))
        })
    }
}

async fn search_names(
    session: &RawSftpSession,
    path: &str,
    query: &str,
    mode: NameSearchMode,
) -> FsResult<NameSearchResult> {
    // A trailing slash makes lstat follow a symlink to a directory.
    let trimmed = path.trim_end_matches('/');
    let path = if trimmed.is_empty() { path } else { trimmed };
    require_directory(session, path).await?;
    let root = session
        .realpath(path)
        .await
        .map_err(|e| error(path, e))?
        .files
        .into_iter()
        .next()
        .ok_or_else(|| FsError::Protocol("SFTP returned no canonical path".into()))?
        .filename;
    let wildcard: Vec<char> = match mode {
        NameSearchMode::Substring => Vec::new(),
        NameSearchMode::Wildcard => query.chars().collect(),
    };

    let mut result = NameSearchResult::default();
    let mut pending = VecDeque::from([root.clone()]);
    while let Some(parent) = pending.pop_front() {
        let handle = match open_search_directory(session, &parent).await {
            Ok(handle) => handle,
            Err(
                FsError::PermissionDenied(_) | FsError::NotFound(_) | FsError::NotADirectory(_),
            ) if parent != root => {
                result.skipped_directories = true;
                continue;
            }
            Err(error) => return Err(error),
        };
        // Read one SFTP NAME packet at a time. The high-level read_dir would
        // fetch the whole directory before the visit limit could be enforced.
        loop {
            let batch = match read_directory_batch(session, &parent, &handle).await {
                Ok(Some(batch)) => batch,
                Ok(None) => break,
                Err(FsError::PermissionDenied(_) | FsError::NotFound(_)) if parent != root => {
                    result.skipped_directories = true;
                    break;
                }
                Err(error) => return Err(error),
            };
            for File {
                filename: name,
                attrs,
                ..
            } in batch
            {
                if matches!(name.as_str(), "." | "..") {
                    continue;
                }
                validate_name(&name)?;
                if kind(&attrs) == FileKind::Dir {
                    pending.push_back(join(&parent, &name));
                }
                let matched = match mode {
                    NameSearchMode::Substring => name.contains(query),
                    NameSearchMode::Wildcard => crate::wildcard::matches(&wildcard, &name),
                };
                if matched {
                    result.matches.push(NameMatch {
                        parent: parent.clone(),
                        name,
                    });
                }
                result.visited += 1;
                if result.visited == NAME_SEARCH_LIMIT {
                    result.limit_reached = true;
                    return Ok(result);
                }
            }
        }
        session.close(handle).await.map_err(|e| error(&parent, e))?;
    }
    Ok(result)
}

async fn require_directory(session: &RawSftpSession, path: &str) -> FsResult<()> {
    let attrs = session.lstat(path).await.map_err(|e| error(path, e))?.attrs;
    if kind(&attrs) != FileKind::Dir {
        return Err(FsError::NotADirectory(path.to_owned()));
    }
    Ok(())
}

async fn open_search_directory(session: &RawSftpSession, path: &str) -> FsResult<String> {
    require_directory(session, path).await?;
    Ok(session
        .opendir(path)
        .await
        .map_err(|e| error(path, e))?
        .handle)
}

async fn read_directory_batch(
    session: &RawSftpSession,
    path: &str,
    handle: &str,
) -> FsResult<Option<Vec<File>>> {
    match session.readdir(handle).await {
        Ok(batch) if !batch.files.is_empty() => Ok(Some(batch.files)),
        Ok(_) => Err(FsError::Protocol(
            "SFTP returned an empty directory packet".into(),
        )),
        Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => Ok(None),
        Err(err) => Err(error(path, err)),
    }
}

async fn raw_session(
    connection: &Connection,
    path: &str,
    stream: impl AsyncRead + AsyncWrite + Send + Unpin + 'static,
) -> FsResult<RawSftpSession> {
    let session = RawSftpSession::new(stream);
    session.set_timeout(REQUEST_TIMEOUT_SECS);
    session
        .init()
        .await
        .map_err(|e| connection_error(connection, path, e))?;
    Ok(session)
}

/// Where the answer to a channel request comes from.
trait ChannelReplies {
    fn next_reply(&mut self) -> impl Future<Output = Option<ChannelMsg>> + Send;
}

impl ChannelReplies for russh::Channel<russh::client::Msg> {
    fn next_reply(&mut self) -> impl Future<Output = Option<ChannelMsg>> + Send {
        self.wait()
    }
}

/// The server's answer to a subsystem request. Nothing but an explicit
/// refusal means the server has no SFTP: no answer `within` is a timeout.
async fn subsystem_answer(replies: &mut impl ChannelReplies, within: Duration) -> FsResult<()> {
    let answer = async {
        loop {
            match replies.next_reply().await {
                Some(ChannelMsg::Success) => return Ok(()),
                Some(ChannelMsg::Failure) => return Err(FsError::SftpUnavailable),
                None | Some(ChannelMsg::Close | ChannelMsg::Eof) => {
                    return Err(FsError::Protocol(
                        "the channel closed before the SFTP server started".into(),
                    ))
                }
                // Window adjustments and the like.
                Some(_) => {}
            }
        }
    };
    tokio::time::timeout(within, answer)
        .await
        .unwrap_or(Err(FsError::TimedOut))
}

fn validate_name(name: &str) -> FsResult<()> {
    if name.is_empty() || name.contains(['/', '\0']) {
        return Err(FsError::Protocol(
            "SFTP returned an invalid directory entry name".into(),
        ));
    }
    Ok(())
}

fn kind(meta: &Metadata) -> FileKind {
    // Not `Metadata::is_*`: they test bits with `contains`, and a symlink's
    // type bits contain a regular file's.
    match meta.permissions.unwrap_or(0) & 0o170_000 {
        0o040_000 => FileKind::Dir,
        0o100_000 => FileKind::File,
        0o120_000 => FileKind::Symlink,
        _ => FileKind::Other,
    }
}

fn stat(meta: &Metadata) -> FileStat {
    FileStat {
        kind: kind(meta),
        size: meta.size.unwrap_or(0),
        modified: meta.mtime.map(u64::from),
        permissions: meta.permissions.map(|mode| mode & 0o7777),
    }
}

fn entry(name: String, meta: &Metadata) -> FileEntry {
    let FileStat {
        kind,
        size,
        modified,
        permissions,
    } = stat(meta);
    FileEntry {
        name,
        kind,
        size,
        size_unknown: meta.size.is_none(),
        modified,
        permissions,
        uid: meta.uid,
        gid: meta.gid,
        link_target: None,
    }
}

fn connection_was_lost(connection: &Connection, error: &SftpError) -> bool {
    // A dropped SFTP channel alone can also produce I/O or response errors.
    // Check the SSH transport and preserve ordinary SFTP status failures.
    connection.is_closed()
        && match error {
            SftpError::IO(_) | SftpError::UnexpectedBehavior(_) | SftpError::Timeout => true,
            SftpError::Status(status) => {
                matches!(
                    status.status_code,
                    StatusCode::NoConnection | StatusCode::ConnectionLost
                )
            }
            _ => false,
        }
}

fn connection_error(connection: &Connection, path: &str, failure: SftpError) -> FsError {
    if connection_was_lost(connection, &failure) {
        FsError::NotConnected
    } else {
        error(path, failure)
    }
}

fn error(path: &str, e: SftpError) -> FsError {
    match e {
        SftpError::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => FsError::NotFound(path.to_owned()),
            StatusCode::PermissionDenied => FsError::PermissionDenied(path.to_owned()),
            _ => FsError::Protocol(format!("{path}: {}", status.error_message)),
        },
        SftpError::Timeout => FsError::TimedOut,
        other => FsError::Protocol(other.to_string()),
    }
}

fn seek_error(path: &str, e: std::io::Error) -> FsError {
    FsError::Io(format!("{path}: {e}"))
}

/// Whether `name` starts with `prefix`, ignoring case.
fn starts_with_any_case(name: &str, prefix: &str) -> bool {
    let mut name = name.chars().flat_map(char::to_lowercase);
    prefix
        .chars()
        .flat_map(char::to_lowercase)
        .all(|expected| name.next() == Some(expected))
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use super::*;

    /// Replies in order, then nothing more (the server went quiet).
    struct Scripted(VecDeque<ChannelMsg>);

    impl ChannelReplies for Scripted {
        fn next_reply(&mut self) -> impl Future<Output = Option<ChannelMsg>> + Send {
            let next = self.0.pop_front();
            async move {
                match next {
                    Some(message) => Some(message),
                    None => std::future::pending().await,
                }
            }
        }
    }

    fn replies(messages: impl IntoIterator<Item = ChannelMsg>) -> Scripted {
        Scripted(messages.into_iter().collect())
    }

    #[test]
    fn openssh_takes_the_symlink_target_first_and_the_draft_the_link() {
        let openssh = ["posix-rename@openssh.com", "hardlink@openssh.com"];
        let order = SymlinkOrder::of_server(openssh.into_iter());
        assert_eq!(order, SymlinkOrder::TargetFirst);
        assert_eq!(order.arguments("target", "link"), ("target", "link"));
        let draft = SymlinkOrder::of_server(["check-file", "copy-data"].into_iter());
        assert_eq!(draft, SymlinkOrder::LinkFirst);
        assert_eq!(draft.arguments("target", "link"), ("link", "target"));
        assert_eq!(
            SymlinkOrder::of_server(std::iter::empty()),
            SymlinkOrder::LinkFirst
        );
    }

    #[tokio::test]
    async fn only_a_refused_subsystem_means_the_server_has_no_sftp() {
        let within = Duration::from_secs(1);
        let adjusted = || ChannelMsg::WindowAdjusted { new_size: 1 };
        assert_eq!(
            subsystem_answer(&mut replies([adjusted(), ChannelMsg::Success]), within).await,
            Ok(())
        );
        assert_eq!(
            subsystem_answer(&mut replies([adjusted(), ChannelMsg::Failure]), within).await,
            Err(FsError::SftpUnavailable)
        );
        assert!(matches!(
            subsystem_answer(&mut replies([ChannelMsg::Close]), within).await,
            Err(FsError::Protocol(_))
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn a_server_that_does_not_answer_times_out_rather_than_lacking_sftp() {
        assert_eq!(
            subsystem_answer(&mut replies([]), SUBSYSTEM_TIMEOUT).await,
            Err(FsError::TimedOut)
        );
    }
}
