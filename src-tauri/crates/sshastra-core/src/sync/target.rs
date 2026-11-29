//! Sync targets (ADR 0003, "Sync targets"): storage the user owns where every
//! computer reads and writes one encrypted sync file. A write replaces the
//! file only if it is still at the revision the writer read.

mod folder;
mod git;
mod webdav;

use std::io;

use serde::{Deserialize, Serialize};

pub use folder::FolderTarget;
pub use git::{git_available, GitTarget, DEFAULT_BRANCH};
pub use webdav::WebDavTarget;

use crate::ssh::BoxFuture;

/// The one file every target stores.
pub const SYNC_FILE_NAME: &str = "sshastra-sync.sshastra-backup";

/// A version of the sync file as its target knows it (a hash, an ETag, a
/// commit id): opaque, compared only for equality.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Revision(pub String);

/// The sync file and its revision. `others` holds other versions the target
/// found beside it (a synced folder's conflicted copies), merged as extra
/// remotes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Versioned {
    pub bytes: Vec<u8>,
    pub revision: Revision,
    pub others: Vec<Vec<u8>>,
}

#[derive(Debug, thiserror::Error)]
pub enum SyncTargetError {
    /// The file changed since it was read.
    #[error("the sync file changed meanwhile")]
    Conflict,
    #[error("the target refused the credentials")]
    Unauthorized,
    #[error("the target's certificate is not trusted")]
    Certificate,
    /// The folder (collection, repository) does not exist.
    #[error("the sync target does not exist")]
    NotFound,
    /// Something the target needs is missing on this computer (e.g. `git`).
    #[error("the sync target cannot be used here: {0}")]
    Unavailable(String),
    #[error("the sync target cannot be reached: {0}")]
    Unreachable(String),
    #[error(transparent)]
    Io(#[from] io::Error),
}

impl SyncTargetError {
    /// The error's kind as the UI words it.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Conflict => "conflict",
            Self::Unauthorized => "unauthorized",
            Self::Certificate => "certificate",
            Self::NotFound => "notFound",
            Self::Unavailable(_) => "unavailable",
            Self::Unreachable(_) => "unreachable",
            Self::Io(_) => "io",
        }
    }
}

pub trait SyncTarget: Send + Sync {
    /// `None` when the target holds no sync file yet.
    fn read(&self) -> BoxFuture<'_, Result<Option<Versioned>, SyncTargetError>>;
    /// Replaces the file only if it is still at `expected` (`None`: still
    /// absent); otherwise `Err(SyncTargetError::Conflict)`.
    fn write<'a>(
        &'a self,
        bytes: &'a [u8],
        expected: Option<&'a Revision>,
    ) -> BoxFuture<'a, Result<Revision, SyncTargetError>>;
}
