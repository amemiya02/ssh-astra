//! Remote file systems: what the File panel browses, and what file
//! operations, transfers and remote editing act on.
//!
//! [`RemoteFs`] is the seam: [`SftpFs`] implements it over a Host's
//! Connection (`Connection::open_sftp`), [`LimitedFs`] over shell commands
//! and `scp` where the server has no SFTP (`Connection::open_files`), and
//! tests may swap in an in-memory fake. Paths are POSIX strings as the
//! server sees them.

mod archive;
mod auto_upload;
mod compare;
mod drag_staging;
mod environment;
mod exclude;
mod folder_compare;
mod folder_sync;
mod host_copy;
mod limited;
mod live;
mod local;
mod mux;
mod packed;
mod properties;
mod registry;
mod sftp;
mod staged_write;
mod sudo_save;
mod tar;
mod transfer;

pub(crate) use archive::probe_archive_tools;
pub use archive::ArchiveTools;
pub use auto_upload::{
    run_auto_upload, watch_events, AutoUpload, AutoUploadReport, AutoUploadStop, AutoUploadTarget,
    DiskKinds, LocalKinds, Plan as AutoUploadPlan, Planner as AutoUploadPlanner, QueueTarget,
    WatchEvent, AUTO_UPLOAD_DEBOUNCE,
};
pub use compare::{compare, Comparison};
pub use drag_staging::{DragStageId, DragStaging};
pub use environment::is_variable_name;
pub use exclude::{ExcludeRules, DEFAULT_UPLOAD_EXCLUDE};
pub use folder_compare::{
    compare_folders, compare_listings, Difference, FolderComparison, FolderEntry, ListingComparison,
};
pub use folder_sync::{
    plan_sync, queue_planned, remove_planned, sync_folders, LeftEntry, SyncDirection, SyncFailure,
    SyncLeft, SyncPlan, SyncReport,
};
pub use host_copy::{copy_entry, copy_through, CopyRoute};
pub use limited::LimitedFs;
pub use live::LiveHostFs;
pub use local::{DiskBrowser, DiskFs, LocalFs};
pub use mux::SftpMux;
pub use packed::{PackedKeep, PackedPublished, PackedRead, PackedWrite};
pub use properties::{
    checksum_through, folder_size_by_walking, ids_request, names_reply, ComputedBy, DiskSpace,
    FileChecksum, OwnerNames,
};
pub use registry::{FsId, FsRegistry};
pub use sftp::{SftpFs, SymlinkOrder};
pub use staged_write::StagedRemoteWrite;
pub use sudo_save::{is_sudoers, save_as_root, SudoersCheck};
pub use transfer::{
    AfterQueue, ConflictAction, ConflictAnswer, ConflictDefault, ConflictSide, OpenRemote,
    QueueMove, RemoteTransfer, Transfer, TransferDirection, TransferHost, TransferId,
    TransferQueue, TransferSettings, TransferState, STALL_AFTER,
};

use std::future::Future;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::oneshot;

use crate::ssh::BoxFuture;

/// What a path is. A symlink is reported as such by [`RemoteFs::list_dir`]
/// (with its target's kind in [`FileEntry::link_target`]); [`RemoteFs::stat`]
/// follows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    File,
    Dir,
    Symlink,
    /// Sockets, devices, FIFOs.
    Other,
}

/// A path's metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub kind: FileKind,
    /// Bytes; 0 when the server does not say.
    pub size: u64,
    /// Seconds since the Unix epoch.
    pub modified: Option<u64>,
    /// Permission bits only (`0o755`), without the file type.
    pub permissions: Option<u32>,
}

/// What a transfer copies from its source onto a file it wrote
/// ([`RemoteFs::set_metadata`], [`LocalFs::set_metadata`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct KeptMetadata {
    /// Seconds since the Unix epoch. The access time becomes the present.
    pub modified: Option<u64>,
    /// Permission bits only (`0o755`).
    pub permissions: Option<u32>,
}

/// One entry of a directory listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub kind: FileKind,
    pub size: u64,
    /// SFTP omitted the size. Display and count paths continue to use zero.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub size_unknown: bool,
    pub modified: Option<u64>,
    pub permissions: Option<u32>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    /// For a symlink, the kind of what it points to (`None` if it dangles);
    /// `None` for anything else.
    pub link_target: Option<FileKind>,
}

/// A directory's resolved absolute path and its entries (unordered, without
/// `.` and `..`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub path: String,
    pub entries: Vec<FileEntry>,
}

/// How a name search matches an entry's basename. Matching is case-sensitive.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NameSearchMode {
    Substring,
    /// `*` matches any run of characters, and `?` matches one character.
    Wildcard,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NameMatch {
    pub parent: String,
    pub name: String,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NameSearchResult {
    pub matches: Vec<NameMatch>,
    pub visited: usize,
    pub limit_reached: bool,
    pub skipped_directories: bool,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionScope {
    #[default]
    Entry,
    Recursive,
    DirectoriesOnly,
}

/// Ownership edits apply to the selected entry. The scope governs the mode change.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionChange {
    pub mode: Option<u32>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    #[serde(default)]
    pub scope: PermissionScope,
}

/// Which optional operations a [`RemoteFs`] backend supports. The File panel
/// hides the entries for the rest and says so. Browsing, creating, deleting,
/// uploading and downloading are not optional.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsCapabilities {
    /// Renaming, which cut / paste and drag moves also use.
    pub rename: bool,
    /// Mode and ownership edits.
    pub permissions: bool,
    /// [`RemoteFs::search_names`].
    pub search: bool,
    /// [`RemoteFs::compress`] and [`RemoteFs::extract_archive`].
    pub archive: bool,
    /// A stopped transfer continues from its staged bytes instead of starting over.
    pub resume: bool,
    /// A folder with many files can move as one archive stream
    /// ([`RemoteFs::read_packed`], [`RemoteFs::write_packed`]).
    pub packed: bool,
    /// [`RemoteFs::environment_variable`], for `$NAME` in the path bar.
    pub environment: bool,
    /// [`RemoteFs::create_symlink`] and [`RemoteFs::read_link`].
    pub symlink: bool,
    /// Limited file access ([`LimitedFs`]): the server has no SFTP, so the
    /// File panel says so. Not an operation; never part of [`Self::ALL`].
    pub limited: bool,
}

impl FsCapabilities {
    pub const ALL: Self = Self {
        rename: true,
        permissions: true,
        search: true,
        archive: true,
        resume: true,
        packed: true,
        environment: true,
        symlink: true,
        limited: false,
    };
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FsError {
    /// The Host has no live Connection to browse over.
    #[error("not connected")]
    NotConnected,
    #[error("no such file or directory: {0}")]
    NotFound(String),
    #[error("permission denied: {0}")]
    PermissionDenied(String),
    #[error("ownership is unavailable: {0}")]
    OwnershipUnavailable(String),
    #[error("not a directory: {0}")]
    NotADirectory(String),
    /// Creating or renaming onto a name that is already taken.
    #[error("already exists: {0}")]
    AlreadyExists(String),
    #[error("invalid file name")]
    InvalidName,
    #[error("atomic replacement is unavailable")]
    AtomicReplacementUnavailable,
    #[error("archive operations require an SSH Connection")]
    ArchiveUnavailable,
    #[error("unsupported archive name: {0}")]
    ArchiveUnsupported(String),
    #[error("the archive is missing or is not a file")]
    ArchiveNotAFile,
    #[error("{0} is missing on the Host")]
    ArchiveToolMissing(&'static str),
    #[error("{0}")]
    ArchiveFailed(String),
    #[error("{message}")]
    ArchiveIncomplete { path: String, message: String },
    /// A file bigger than a whole-file read allows ([`READ_FILE_LIMIT`]).
    #[error("{path} is larger than {limit} bytes")]
    TooLarge { path: String, limit: u64 },
    #[error("the server did not answer in time")]
    TimedOut,
    /// A command run on the Host (e.g. an archive tool) passed its deadline.
    #[error("the command on the Host did not finish in time")]
    CommandTimedOut,
    /// The Host's environment variables could not be read (e.g. the
    /// Connection allows no commands).
    #[error("could not read the environment: {0}")]
    EnvironmentUnavailable(String),
    /// The SFTP session or its Connection failed, or the server refused
    /// for another reason.
    #[error("SFTP error: {0}")]
    Protocol(String),
    /// The server refused the SFTP subsystem: it has none. Opening files
    /// then falls back to Limited file access; a timeout never means this.
    #[error("the server has no SFTP subsystem")]
    SftpUnavailable,
    /// A program Limited file access runs is not on the Host.
    #[error("{0} is not installed on the Host")]
    ToolMissing(&'static str),
    /// A command Limited file access ran on the Host failed; what it said.
    #[error("{0}")]
    HostCommand(String),
    /// A local file could not be read or written.
    #[error("{0}")]
    Io(String),
    /// Elevated file access (ADR 0005): the Host has no `sudo`.
    #[error("sudo is not installed on the Host")]
    SudoUnavailable,
    /// Elevated file access: no `sftp-server` program to run through `sudo`.
    #[error("the Host has no sftp-server program to run through sudo")]
    SftpServerNotFound,
    /// Elevated file access: three wrong `sudo` passwords.
    #[error("sudo did not accept the password")]
    SudoPasswordIncorrect,
    /// Elevated file access: `sudo` ended without starting the SFTP server;
    /// what it said, markers removed, at most 2 KiB.
    #[error("sudo refused: {0}")]
    SudoRefused(String),
    /// Elevated file access: `sudo` neither asked for the password nor started
    /// the SFTP server in time (e.g. it asked another question); its output.
    #[error("sudo did not start the SFTP server in time: {0}")]
    SudoTimedOut(String),
    /// This file system cannot copy on the Host itself (no commands, or
    /// they would run as another user): [`copy_entry`] copies through this
    /// computer instead. Never reaches the UI.
    #[error("copying on the Host is unavailable")]
    CopyUnavailable,
    /// Copying a folder into itself or one of its folders.
    #[error("cannot copy a folder into itself: {0}")]
    CopyIntoItself(String),
    /// The user cancelled a question (the `sudo` password).
    #[error("cancelled")]
    Cancelled,
    /// A sudoers file failed `visudo`'s check, so nothing was replaced;
    /// what `visudo` said.
    #[error("the sudoers check failed: {0}")]
    SudoersInvalid(String),
}

impl FsError {
    /// Log the category without including a path or a server error payload.
    pub(crate) fn log_kind(&self) -> &'static str {
        match self {
            Self::NotConnected => "notConnected",
            Self::NotFound(_) => "notFound",
            Self::PermissionDenied(_) => "permissionDenied",
            Self::OwnershipUnavailable(_) => "ownershipUnavailable",
            Self::NotADirectory(_) => "notADirectory",
            Self::AlreadyExists(_) => "alreadyExists",
            Self::InvalidName => "invalidName",
            Self::AtomicReplacementUnavailable => "atomicReplacementUnavailable",
            Self::ArchiveUnavailable => "archiveUnavailable",
            Self::ArchiveUnsupported(_) => "archiveUnsupported",
            Self::ArchiveNotAFile => "archiveNotAFile",
            Self::ArchiveToolMissing(_) => "archiveToolMissing",
            Self::ArchiveFailed(_) => "archiveFailed",
            Self::ArchiveIncomplete { .. } => "archiveIncomplete",
            Self::TooLarge { .. } => "tooLarge",
            Self::TimedOut => "timedOut",
            Self::CommandTimedOut => "commandTimedOut",
            Self::EnvironmentUnavailable(_) => "environmentUnavailable",
            Self::Protocol(_) => "protocol",
            Self::SftpUnavailable => "sftpUnavailable",
            Self::ToolMissing(_) => "toolMissing",
            Self::HostCommand(_) => "hostCommand",
            Self::Io(_) => "io",
            Self::SudoUnavailable => "sudoUnavailable",
            Self::SftpServerNotFound => "sftpServerNotFound",
            Self::SudoPasswordIncorrect => "sudoPasswordIncorrect",
            Self::SudoRefused(_) => "sudoRefused",
            Self::SudoTimedOut(_) => "sudoTimedOut",
            Self::CopyUnavailable => "copyUnavailable",
            Self::CopyIntoItself(_) => "copyIntoItself",
            Self::Cancelled => "cancelled",
            Self::SudoersInvalid(_) => "sudoersInvalid",
        }
    }
}

pub type FsResult<T> = Result<T, FsError>;

/// The most [`RemoteFs::read_file`] reads into memory: 10 MB.
pub const READ_FILE_LIMIT: u64 = 10 * 1024 * 1024;

/// A file opened for streaming reads ([`RemoteFs::open_read`],
/// [`LocalFs::open_read`]).
pub type FileReader = Box<dyn AsyncRead + Send + Unpin>;

/// A file opened for streaming writes ([`RemoteFs::create_write`],
/// [`LocalFs::create_write`]). Call `shutdown().await` when done: that
/// flushes and closes it, and reports a failed close.
pub type FileWriter = Box<dyn AsyncWrite + Send + Unpin>;

/// A Host's file system as the File panel sees it. Object safe, so callers
/// hold an `Arc<dyn RemoteFs>` and tests can pass a fake.
pub trait RemoteFs: Send + Sync {
    /// The optional operations this backend supports; none unless it says so.
    fn capabilities(&self) -> FsCapabilities {
        FsCapabilities::default()
    }

    /// Identifies a remote filesystem across Connections for transfer staging.
    fn transfer_namespace(&self) -> Option<&str> {
        None
    }

    /// Whether a streamed read or write failed because its Connection ended.
    fn transfer_connection_lost(&self, _error: &std::io::Error) -> bool {
        false
    }

    /// How many files the server lets this session hold open at once, when
    /// it says (`None`: no known limit).
    fn open_handle_limit(&self) -> BoxFuture<'_, Option<usize>> {
        Box::pin(async { None })
    }

    /// The directory a new File panel opens in: the user's home directory.
    fn home(&self) -> BoxFuture<'_, FsResult<String>>;
    /// `path` made absolute (relative to the home directory), with `.`, `..`
    /// and symlinks resolved by the server.
    fn canonicalize<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>>;
    /// The entries of the directory `path`.
    fn list_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>>;
    /// Entries for traversal, with no lookups of symlink targets.
    fn list_dir_no_follow<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<FileEntry>>> {
        self.list_dir(path)
    }
    /// The metadata of `path`, following symlinks.
    fn stat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>>;
    /// The metadata of `path` itself: a symlink is [`FileKind::Symlink`].
    fn lstat<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileStat>>;

    /// Sums regular file sizes inside a folder, without following symlinks.
    /// Sending or dropping the cancellation sender stops the scan and returns `None`.
    fn folder_size<'a>(
        &'a self,
        path: &'a str,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<u64>>> {
        Box::pin(cancellable_scan(cancelled, sum_folder(self, path)))
    }

    /// The SHA-256 of the file `path` (following a symlink to one). The
    /// default reads it through this computer ([`checksum_through`]).
    /// Sending or dropping the cancellation sender stops it and returns `None`.
    fn checksum<'a>(
        &'a self,
        path: &'a str,
        cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<FileChecksum>>> {
        Box::pin(cancellable_scan(cancelled, checksum_through(self, path)))
    }

    /// The names of the user `uid` and the group `gid` on the Host; `None`
    /// for one it has no name for, or all of them when it cannot say.
    fn owner_names(
        &self,
        _uid: Option<u32>,
        _gid: Option<u32>,
    ) -> BoxFuture<'_, FsResult<OwnerNames>> {
        Box::pin(async { Ok(OwnerNames::default()) })
    }

    /// The size and free space of the file system holding `path`; `None`
    /// when the server cannot say.
    fn disk_space<'a>(&'a self, _path: &'a str) -> BoxFuture<'a, FsResult<Option<DiskSpace>>> {
        Box::pin(async { Ok(None) })
    }

    /// Finds descendant names on SFTP within a bounded scan, without traversing symlinks.
    /// Sending or dropping the cancellation sender stops the scan and returns `None`.
    fn search_names<'a>(
        &'a self,
        _path: &'a str,
        _query: &'a str,
        _mode: NameSearchMode,
        _cancelled: oneshot::Receiver<()>,
    ) -> BoxFuture<'a, FsResult<Option<NameSearchResult>>> {
        Box::pin(async { Err(FsError::Protocol("name search requires SFTP".into())) })
    }

    /// Creates the directory `path` (its parent must exist).
    fn create_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>>;
    /// Creates an empty file at `path`; fails with [`FsError::AlreadyExists`]
    /// if any entry already occupies that path.
    fn create_empty_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let mut writer = self.create_new(path, false).await?;
            writer
                .shutdown()
                .await
                .map_err(|e| FsError::Protocol(format!("{path}: {e}")))
        })
    }

    /// Renames (or moves) `from` to `to`; fails with
    /// [`FsError::AlreadyExists`] rather than replacing an existing `to`.
    fn rename<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, FsResult<()>>;
    /// Copies the file, folder or symlink `from` to `to` (both absolute) on
    /// the Host itself, never replacing an existing `to`
    /// ([`FsError::AlreadyExists`]) and keeping modes and times.
    /// [`FsError::CopyUnavailable`] when this file system cannot, so
    /// [`copy_entry`] copies through this computer; call that instead.
    fn copy_on_host<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async { Err(FsError::CopyUnavailable) })
    }

    /// What the symlink `path` points to, exactly as stored.
    fn read_link<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<String>> {
        Box::pin(async move { Err(FsError::Protocol(format!("{path}: cannot read links"))) })
    }

    /// Creates the symlink `link` pointing to `target` (stored as given, so a
    /// relative target is relative to the link's folder); never replaces an
    /// existing `link` ([`FsError::AlreadyExists`]).
    fn create_symlink<'a>(
        &'a self,
        _target: &'a str,
        link: &'a str,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { Err(FsError::Protocol(format!("{link}: cannot create links"))) })
    }

    /// Packs direct children of the absolute directory into a new `.tar.gz`
    /// or `.zip` (by the archive's extension).
    /// Both the selected entries and the output are leaf names in that directory.
    fn compress<'a>(
        &'a self,
        _directory: &'a str,
        _names: &'a [String],
        _archive: &'a str,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async { Err(FsError::ArchiveUnavailable) })
    }

    /// Which archive tools the Host has, for the File panel to disable the
    /// formats it cannot make or expand. Asked once per Connection.
    fn archive_tools(&self) -> BoxFuture<'_, FsResult<ArchiveTools>> {
        Box::pin(async { Err(FsError::ArchiveUnavailable) })
    }

    /// Expands a named archive in the absolute directory: a tar or zip into a
    /// new sibling directory named for the archive without its extension, a
    /// single `.gz` / `.bz2` / `.xz` / `.zst` file into a new sibling file.
    fn extract_archive<'a>(
        &'a self,
        _directory: &'a str,
        _archive: &'a str,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async { Err(FsError::ArchiveUnavailable) })
    }

    /// The value of the environment variable `name` on the Host (`None`: not
    /// set), as text to use in a path. `name` must pass [`is_variable_name`].
    fn environment_variable<'a>(
        &'a self,
        _name: &'a str,
    ) -> BoxFuture<'a, FsResult<Option<String>>> {
        Box::pin(async {
            Err(FsError::EnvironmentUnavailable(
                "this file system has no environment".into(),
            ))
        })
    }

    /// Whether [`Self::read_packed`] and [`Self::write_packed`] can run now:
    /// the Connection allows commands and the Host has the tools.
    fn packed_available(&self) -> BoxFuture<'_, bool> {
        Box::pin(async { false })
    }

    /// A tar stream of `members`, paths relative to the absolute folder
    /// `root`, in order. Symlinks are followed and hard links stored whole,
    /// as a transfer copies them. The caller checks every entry.
    fn read_packed<'a>(
        &'a self,
        _root: &'a str,
        _members: &'a [String],
    ) -> BoxFuture<'a, FsResult<PackedRead>> {
        Box::pin(async { Err(FsError::ArchiveUnavailable) })
    }

    /// Takes a tar stream to extract privately next to the absolute folder
    /// `base`, keeping what `keep` says from its headers, then moves `roots`
    /// (paths relative to `base` that do not exist yet, whose parents do)
    /// into place in order, never replacing anything.
    fn write_packed<'a>(
        &'a self,
        _base: &'a str,
        _roots: &'a [String],
        _keep: PackedKeep,
    ) -> BoxFuture<'a, FsResult<PackedWrite>> {
        Box::pin(async { Err(FsError::ArchiveUnavailable) })
    }

    /// Deletes a file or symlink (never what it points to).
    fn remove_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>>;
    /// Deletes an empty directory; see [`remove_tree`] for a full one.
    fn remove_dir<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<()>>;
    /// Sets the permission bits (`0o755`) of `path`, following symlinks.
    fn set_permissions<'a>(&'a self, path: &'a str, mode: u32) -> BoxFuture<'a, FsResult<()>>;
    /// Sets the modification time and permission bits given in `change`, in
    /// one request where the backend can, following symlinks.
    fn set_metadata<'a>(
        &'a self,
        path: &'a str,
        _change: KeptMetadata,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { Err(FsError::Protocol(format!("{path}: cannot set times"))) })
    }
    /// Sets the requested numeric IDs and keeps either omitted ID.
    fn set_ownership<'a>(
        &'a self,
        path: &'a str,
        _uid: Option<u32>,
        _gid: Option<u32>,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move { Err(FsError::OwnershipUnavailable(path.to_owned())) })
    }

    // Contents, streamed (transfers); `read_file` / `write_file` wrap them.

    /// Opens the file `path` to read it from the start.
    fn open_read<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileReader>> {
        self.open_read_at(path, 0)
    }
    /// Opens a file to read from the given byte offset.
    fn open_read_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileReader>>;
    /// Opens an existing regular file to write from the given offset without
    /// truncating it. For a staging file, the caller also checks `lstat`.
    fn open_write_at<'a>(
        &'a self,
        path: &'a str,
        offset: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>>;

    /// Creates the file `path`, or empties it if it exists (keeping its
    /// permissions), to write it. Finish with `shutdown().await`.
    fn create_write<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<FileWriter>>;

    /// Exclusively creates a file. Existing paths, including
    /// symlinks, are never opened. Private files are created with mode `0o600`.
    fn create_new<'a>(
        &'a self,
        path: &'a str,
        private: bool,
    ) -> BoxFuture<'a, FsResult<FileWriter>>;

    /// [`Self::create_new`] for exactly `size` bytes: a backend that has to
    /// announce a file's size before its contents (Limited file access)
    /// streams it instead of holding it. Writing any other number of bytes
    /// fails.
    fn create_new_sized<'a>(
        &'a self,
        path: &'a str,
        private: bool,
        _size: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.create_new(path, private)
    }

    /// [`Self::create_write`] for exactly `size` bytes, as
    /// [`Self::create_new_sized`].
    fn create_write_sized<'a>(
        &'a self,
        path: &'a str,
        _size: u64,
    ) -> BoxFuture<'a, FsResult<FileWriter>> {
        self.create_write(path)
    }

    /// Publishes a staged transfer. This is separate from the non-replacing
    /// file browser rename operation.
    fn publish_transfer<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
    ) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(publish_by_plain_rename(self, from, to, overwrite))
    }

    /// Publishes a fresh stage in one operation. An overwrite requires an
    /// explicit atomic implementation. Validate just before sending the rename.
    fn publish_atomic<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
        overwrite: bool,
        authorized: &'a (dyn Fn() -> bool + Sync),
    ) -> BoxFuture<'a, FsResult<bool>> {
        Box::pin(async move {
            if overwrite {
                return Err(FsError::AtomicReplacementUnavailable);
            }
            if !authorized() {
                return Ok(false);
            }
            self.rename(from, to).await.map(|()| true)
        })
    }

    /// The whole contents of the file `path`, in memory (small files, e.g.
    /// remote editing): [`FsError::TooLarge`] past [`READ_FILE_LIMIT`].
    fn read_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, FsResult<Vec<u8>>> {
        Box::pin(async move {
            let reader = self.open_read(path).await?;
            let mut data = Vec::new();
            reader
                .take(READ_FILE_LIMIT + 1)
                .read_to_end(&mut data)
                .await
                .map_err(|e| FsError::Protocol(format!("{path}: {e}")))?;
            if data.len() as u64 > READ_FILE_LIMIT {
                return Err(FsError::TooLarge {
                    path: path.to_owned(),
                    limit: READ_FILE_LIMIT,
                });
            }
            Ok(data)
        })
    }

    /// Replaces the contents of the file `path` with `data`, creating it if
    /// needed (an existing file keeps its permissions).
    fn write_file<'a>(&'a self, path: &'a str, data: &'a [u8]) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let mut writer = self.create_write_sized(path, data.len() as u64).await?;
            let io = |e: std::io::Error| FsError::Protocol(format!("{path}: {e}"));
            writer.write_all(data).await.map_err(io)?;
            writer.shutdown().await.map_err(io)
        })
    }
}

async fn publish_by_plain_rename(
    fs: &(impl RemoteFs + ?Sized),
    from: &str,
    to: &str,
    overwrite: bool,
) -> FsResult<()> {
    if overwrite {
        match fs.remove_file(to).await {
            Ok(()) | Err(FsError::NotFound(_)) => {}
            Err(error) => return Err(error),
        }
    }
    fs.rename(from, to).await
}

/// A Host's files as a File panel opens them ([`crate::ssh::Connection::open_files`]).
pub enum HostFiles {
    Sftp(Box<SftpFs>),
    /// The server has no SFTP subsystem.
    Limited(LimitedFs),
}

impl HostFiles {
    /// The file system, and the SFTP session behind it if there is one.
    pub fn into_shared(self) -> (Arc<dyn RemoteFs>, Option<Arc<SftpFs>>) {
        match self {
            Self::Sftp(fs) => {
                let fs: Arc<SftpFs> = Arc::from(fs);
                (fs.clone(), Some(fs))
            }
            Self::Limited(fs) => (Arc::new(fs), None),
        }
    }
}

/// The directory the user asked for, as the File panel shows it: `""` and
/// `~` mean the home directory and `~/x` is under it; anything else is
/// resolved by the server. Fails with [`FsError::NotADirectory`] for a file.
pub async fn browse(fs: &dyn RemoteFs, path: &str) -> FsResult<Listing> {
    let path = match path.strip_prefix('~') {
        Some("") => fs.home().await?,
        Some(rest) if rest.starts_with('/') => format!("{}{rest}", fs.home().await?),
        _ if path.is_empty() => fs.home().await?,
        _ => path.to_owned(),
    };
    let path = fs.canonicalize(&path).await?;
    if fs.stat(&path).await?.kind != FileKind::Dir {
        return Err(FsError::NotADirectory(path));
    }
    let entries = fs.list_dir(&path).await?;
    Ok(Listing { path, entries })
}

/// How many paths [`probe_paths`] checks in one call.
pub const MAX_PROBED_PATHS: usize = 10;

/// A path named in Terminal output that exists: a file or a folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbedPath {
    /// As looked up, with `~` expanded.
    pub path: String,
    pub kind: FileKind,
    /// Bytes; 0 for a folder.
    pub size: u64,
}

/// Which of `paths` (absolute, `~` or `~/x`) are files or folders, following
/// symlinks, in order; `None` for the rest, including any past
/// [`MAX_PROBED_PATHS`]. The paths are looked up at once.
pub async fn probe_paths(fs: Arc<dyn RemoteFs>, paths: Vec<String>) -> Vec<Option<ProbedPath>> {
    let mut found = vec![None; paths.len()];
    let home = if paths
        .iter()
        .take(MAX_PROBED_PATHS)
        .any(|p| p.starts_with('~'))
    {
        fs.home().await.ok()
    } else {
        None
    };
    let mut lookups = tokio::task::JoinSet::new();
    for (index, path) in paths.into_iter().take(MAX_PROBED_PATHS).enumerate() {
        let path = match (path.strip_prefix('~'), &home) {
            (Some(""), Some(home)) => home.clone(),
            (Some(rest), Some(home)) if rest.starts_with('/') => format!("{home}{rest}"),
            (Some(_), _) => continue,
            (None, _) => path,
        };
        let fs = fs.clone();
        lookups.spawn(async move {
            let stat = fs.stat(&path).await.ok()?;
            let size = if stat.kind == FileKind::File {
                stat.size
            } else {
                0
            };
            matches!(stat.kind, FileKind::File | FileKind::Dir).then_some((
                index,
                ProbedPath {
                    path,
                    kind: stat.kind,
                    size,
                },
            ))
        });
    }
    while let Some(result) = lookups.join_next().await {
        if let Ok(Some((index, probed))) = result {
            found[index] = Some(probed);
        }
    }
    found
}

/// How many entries [`remove_tree`] would delete at `path`: 1 for a file or
/// symlink, else the directory plus everything under it. Symlinks are not
/// followed.
pub async fn count_tree(fs: &dyn RemoteFs, path: &str) -> FsResult<u64> {
    Ok(walk(fs, path).await?.len() as u64)
}

async fn cancellable_scan<T>(
    mut cancelled: oneshot::Receiver<()>,
    scan: impl Future<Output = FsResult<T>>,
) -> FsResult<Option<T>> {
    tokio::select! {
        biased;
        _ = &mut cancelled => Ok(None),
        result = scan => result.map(Some),
    }
}

/// Strips trailing `/` characters while preserving a root path of all slashes.
pub(crate) fn trim_trailing_slashes(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        path
    } else {
        trimmed
    }
}

/// Joins a `/`-separated relative path onto a local root directory.
pub(crate) fn local_subpath(root: &std::path::Path, rel: &str) -> std::path::PathBuf {
    rel.split('/')
        .filter(|part| !part.is_empty())
        .fold(root.to_path_buf(), |path, part| path.join(part))
}

/// Joins a `/`-separated relative path onto a remote root directory.
pub(crate) fn remote_subpath(root: &str, rel: &str) -> String {
    if rel.is_empty() {
        root.to_owned()
    } else {
        join(root, rel)
    }
}

async fn sum_folder(fs: &(impl RemoteFs + ?Sized), path: &str) -> FsResult<u64> {
    // A trailing slash makes POSIX lstat resolve a directory symlink.
    let path = trim_trailing_slashes(path);
    if fs.lstat(path).await?.kind != FileKind::Dir {
        return Err(FsError::NotADirectory(path.to_owned()));
    }

    let mut bytes: u64 = 0;
    let mut pending = vec![path.to_owned()];
    while let Some(dir) = pending.pop() {
        for entry in fs.list_dir_no_follow(&dir).await? {
            match entry.kind {
                FileKind::Dir => pending.push(join(&dir, &entry.name)),
                FileKind::File => {
                    bytes = bytes.checked_add(entry.size).ok_or_else(|| {
                        FsError::Protocol("folder size exceeds 64-bit byte count".into())
                    })?;
                }
                FileKind::Symlink | FileKind::Other => {}
            }
        }
    }
    Ok(bytes)
}

/// Deletes `path`, and everything in it if it is a directory. Symlinks are
/// deleted, never followed. Stops at the first failure (entries deleted so
/// far stay deleted).
pub async fn remove_tree(fs: &dyn RemoteFs, path: &str) -> FsResult<()> {
    // Children come after their directory in the walk, so deleting in
    // reverse empties each directory before removing it.
    for (path, kind) in walk(fs, path).await?.into_iter().rev() {
        if kind == FileKind::Dir {
            fs.remove_dir(&path).await?;
        } else {
            fs.remove_file(&path).await?;
        }
    }
    Ok(())
}

/// Applies a File panel permissions edit. Entries that are symlinks are skipped.
/// Children are changed before their parent so removing search permission does
/// not prevent changing the rest of the tree.
pub async fn change_permissions(
    fs: &dyn RemoteFs,
    path: &str,
    change: PermissionChange,
) -> FsResult<()> {
    // A trailing slash makes POSIX lstat resolve a directory symlink.
    let path = trim_trailing_slashes(path);
    let root = fs.lstat(path).await?;
    if root.kind == FileKind::Symlink {
        return Ok(());
    }
    if change.uid.is_some() || change.gid.is_some() {
        fs.set_ownership(path, change.uid, change.gid).await?;
    }
    let Some(mode) = change.mode else {
        return Ok(());
    };
    if matches!(change.scope, PermissionScope::Entry) {
        return fs.set_permissions(path, mode).await;
    }
    if matches!(change.scope, PermissionScope::DirectoriesOnly) && mode & 0o111 == 0 {
        return Ok(());
    }
    for (path, kind) in walk(fs, path).await?.into_iter().rev() {
        if kind == FileKind::Symlink
            || (matches!(change.scope, PermissionScope::DirectoriesOnly) && kind != FileKind::Dir)
        {
            continue;
        }
        let stat = fs.lstat(&path).await?;
        let next = match (change.scope, stat.kind) {
            (_, FileKind::Symlink) => continue,
            (PermissionScope::DirectoriesOnly, FileKind::Dir) => {
                let current = stat
                    .permissions
                    .ok_or_else(|| FsError::Protocol(format!("{path}: missing permission bits")))?;
                let next = current | (mode & 0o111);
                if next == current {
                    continue;
                }
                next
            }
            (PermissionScope::DirectoriesOnly, _) => continue,
            _ => mode,
        };
        fs.set_permissions(&path, next).await?;
    }
    Ok(())
}

/// `path` and, for a directory, every entry under it (parents first),
/// without following symlinks.
async fn walk(fs: &dyn RemoteFs, path: &str) -> FsResult<Vec<(String, FileKind)>> {
    let mut found = vec![(path.to_owned(), fs.lstat(path).await?.kind)];
    let mut next = 0;
    while next < found.len() {
        let (dir, kind) = found[next].clone();
        next += 1;
        if kind != FileKind::Dir {
            continue;
        }
        for entry in fs.list_dir_no_follow(&dir).await? {
            found.push((join(&dir, &entry.name), entry.kind));
        }
    }
    Ok(found)
}

/// `name` inside the directory `dir`.
pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// `name`, or with `n` above 0 `name (n)` before the extension: what a copy
/// kept beside a file of the same name is called.
pub fn numbered_name(name: &str, n: u32) -> String {
    if n == 0 {
        return name.to_owned();
    }
    match name.rfind('.').filter(|&dot| dot > 0) {
        Some(dot) => format!("{} ({n}){}", &name[..dot], &name[dot..]),
        None => format!("{name} ({n})"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_numbered_name_has_its_number_before_the_extension() {
        assert_eq!(numbered_name("a.tar.gz", 0), "a.tar.gz");
        assert_eq!(numbered_name("a.tar.gz", 2), "a.tar (2).gz");
        assert_eq!(numbered_name(".bashrc", 1), ".bashrc (1)");
        assert_eq!(numbered_name("empty", 1), "empty (1)");
    }

    #[test]
    fn join_adds_one_separator() {
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/home/a", "b"), "/home/a/b");
    }
}
