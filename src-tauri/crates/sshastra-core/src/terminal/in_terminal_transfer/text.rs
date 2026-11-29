//! What an In-terminal transfer writes into the Terminal, as kinds the app
//! words in the user's language ([`LocalEnd::text`](super::LocalEnd::text)),
//! as it does for error kinds. [`TransferText::english`] is the wording the
//! app's English copy matches, used where no app supplies one (tests).

use crate::files::FsError;

/// One message for the Terminal's screen or for the program to print.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferText {
    /// One file's progress line. The amounts are already formatted
    /// (`1.5 MiB`); `speed` is per second.
    Progress {
        name: String,
        percent: u64,
        done: String,
        total: String,
        speed: String,
    },
    /// A download ended: `count` files saved in `folder` (their names
    /// follow, one per line).
    Saved { count: usize, folder: String },
    /// An upload ended: `count` files and folders sent (their names follow).
    Sent { count: usize },
    /// The user stopped the transfer.
    Stopped,
    /// The transfer was turned down before it began (`rz` / `sz`, which
    /// print no message of their own): nothing chosen, or declined.
    Cancelled,
    /// The program on the Host skipped this file of an upload (`rz` keeps
    /// a file of the same name there unless started with `-y` or `-E`).
    Skipped { name: String },
    /// A Durable Terminal's Connection dropped during the transfer.
    Interrupted,
    /// A transfer program started while Broadcast types into this Terminal.
    DuringBroadcast,
    /// A download was turned down because the user declines every download
    /// from this Host ([`DownloadAnswer::Refuse`](super::DownloadAnswer::Refuse)).
    DownloadsDeclined,
    /// The transfer failed on this side.
    Failed(TransferFailure),
}

/// Why a transfer failed on this side.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferFailure {
    NotFound {
        path: String,
    },
    PermissionDenied {
        path: String,
    },
    NotAFolder {
        path: String,
    },
    /// Not a file, folder or link to a file (a socket, a device), or a
    /// folder where only files are taken.
    NotAFile {
        path: String,
    },
    AlreadyExists {
        path: String,
    },
    NotAbsolute {
        path: String,
    },
    /// A file changed size while it was sent.
    Changed {
        path: String,
    },
    /// A file too large for the protocol (`rz` / `sz` move less than 4 GiB).
    TooLarge {
        path: String,
    },
    NoFreeName {
        name: String,
    },
    /// The data did not match its checksum.
    Checksum,
    /// The program sent nothing for too long.
    Timeout,
    /// The program sent something this client does not understand.
    Protocol,
    /// The program asked for a mode this client does not support.
    Unsupported,
    /// The program on the Host cancelled the transfer.
    Aborted,
    /// Any other local error, worded by the system.
    Io {
        message: String,
    },
}

impl From<FsError> for TransferFailure {
    fn from(error: FsError) -> Self {
        match error {
            FsError::NotFound(path) => Self::NotFound { path },
            FsError::PermissionDenied(path) => Self::PermissionDenied { path },
            FsError::NotADirectory(path) => Self::NotAFolder { path },
            FsError::AlreadyExists(path) => Self::AlreadyExists { path },
            error => Self::Io {
                message: error.to_string(),
            },
        }
    }
}

impl From<std::io::Error> for TransferFailure {
    fn from(error: std::io::Error) -> Self {
        Self::Io {
            message: error.to_string(),
        }
    }
}

impl TransferText {
    /// The English wording (the app's `terminal.inTerminalTransfer` copy).
    pub fn english(&self) -> String {
        match self {
            Self::Progress {
                name,
                percent,
                done,
                total,
                speed,
            } => format!("{name}  {percent}%  {done} / {total}  {speed}/s"),
            Self::Saved { count: 1, folder } => format!("Saved 1 file to {folder}"),
            Self::Saved { count, folder } => format!("Saved {count} files to {folder}"),
            Self::Sent { count: 1 } => "Sent 1 item".into(),
            Self::Sent { count } => format!("Sent {count} items"),
            Self::Stopped => "Stopped".into(),
            Self::Cancelled => "Cancelled".into(),
            Self::Skipped { name } => format!("Skipped by the Host: {name}"),
            Self::Interrupted => "Interrupted: the Connection dropped".into(),
            Self::DuringBroadcast => {
                "Not transferred: Broadcast is typing into this Terminal".into()
            }
            Self::DownloadsDeclined => {
                "Not saved: downloads from this Host are declined in its settings".into()
            }
            Self::Failed(failure) => format!("Transfer failed: {}", failure.english()),
        }
    }
}

impl TransferFailure {
    fn english(&self) -> String {
        match self {
            Self::NotFound { path } => format!("{path} does not exist"),
            Self::PermissionDenied { path } => format!("no permission to use {path}"),
            Self::NotAFolder { path } => format!("{path} is not a folder"),
            Self::NotAFile { path } => format!("{path} cannot be sent"),
            Self::AlreadyExists { path } => format!("{path} already exists"),
            Self::NotAbsolute { path } => format!("{path} is not a full path"),
            Self::Changed { path } => format!("{path} changed while it was sent"),
            Self::TooLarge { path } => format!("{path} is 4 GiB or larger, too large for rz"),
            Self::NoFreeName { name } => format!("no free name for {name}"),
            Self::Checksum => "the data does not match its checksum".into(),
            Self::Timeout => "the program on the Host stopped answering".into(),
            Self::Protocol => "the program on the Host sent something unexpected".into(),
            Self::Unsupported => {
                "the program on the Host asked for a mode SSH Astra does not support".into()
            }
            Self::Aborted => "the program on the Host cancelled the transfer".into(),
            Self::Io { message } => message.clone(),
        }
    }
}
