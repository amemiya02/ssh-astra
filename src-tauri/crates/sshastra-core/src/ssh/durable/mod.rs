//! Durable Terminals (ADR 0004): a shell held on the Host by the helper SSH
//! Astra uploads there, so it keeps running while the Connection is away.
//!
//! The first Durable Terminal on a Connection probes the Host, uploads the
//! helper to `~/.sshastra/bin/` if needed and checks its hash ([`install`]).
//! Each Durable Terminal then runs `start` through the bounded exec entry
//! and attaches to the helper's socket over a `direct-streamlocal` channel,
//! or, where the server refuses those, through the helper's `attach` mode on
//! an exec channel ([`shell`]). Both carry the same frames.
//!
//! # Offsets
//!
//! The helper numbers the raw PTY bytes. The Terminal's own output offsets
//! (`terminal::OutputBuffer`, what the screen acknowledges) count the bytes
//! sent to the screen after transcoding and Shell integration hiding. The
//! two stay separate: a [`DurableShell`] knows the raw offset it has
//! received ([`DurableShell::received`]), which is what a reattach asks the
//! helper for, and acknowledges raw bytes to the helper once the Terminal
//! has taken them from its shell. The Terminal takes them only while its
//! screen keeps up (`terminal::OutputFlow`), so the screen's pace reaches
//! the helper's flow control and, through it, the program on the PTY.

mod install;
mod manage;
mod offsets;
mod shell;

use std::fmt;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) use install::{prepare, ConnectionDurable, Installed};
pub use manage::{clear, end, host_files, list, HostFile, HostFiles, RunningDurable};
pub use offsets::{DurableResume, OffsetTable};
pub(crate) use shell::{AttachError, DurableShell};

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/terminal_helpers.rs"));
}

/// One Durable Terminal's identity on its Host: 16 lowercase hex digits
/// (64 random bits), separate from the pane id. Its socket is
/// `~/.sshastra/run/<id>.sock`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct DurableId(String);

impl DurableId {
    pub fn random() -> Self {
        let bits = uuid::Uuid::new_v4().as_u64_pair().0;
        Self(format!("{bits:016x}"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for DurableId {
    type Error = String;

    fn try_from(text: String) -> Result<Self, String> {
        if text.len() == 16 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            Ok(Self(text))
        } else {
            Err(format!("invalid Durable Terminal id {text:?}"))
        }
    }
}

impl From<DurableId> for String {
    fn from(id: DurableId) -> Self {
        id.0
    }
}

impl fmt::Display for DurableId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Why a Terminal on this Host could not be a Durable Terminal. The
/// Terminal then runs as an ordinary one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DurableUnavailable {
    /// This build of the app carries no helper for the Host's architecture.
    #[error("Durable Terminal is not included in this build")]
    NotIncluded,
    /// The helper runs on Linux x86-64 and arm64 only; `system` is what
    /// `uname -sm` answered.
    #[error("Durable Terminal runs only on Linux x86-64 and arm64, not {system}")]
    UnsupportedSystem { system: String },
    /// The socket path under this home directory would pass Linux's limit.
    #[error("the home directory {home} is too long for the Durable Terminal socket")]
    HomeTooLong { home: String },
    /// The helper on the Host does not match the app's, even after
    /// uploading it again: it is never run.
    #[error("the helper on this Host was changed")]
    HelperChanged,
    /// Uploading, checking or starting the helper failed.
    #[error("Durable Terminal failed: {reason}")]
    Failed { reason: String },
}

/// The CPU architectures the helper is built for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HelperArch {
    X86_64,
    Aarch64,
}

/// One embedded helper binary and its hash.
pub(crate) struct Helper {
    pub(crate) bytes: &'static [u8],
    pub(crate) sha256: [u8; 32],
}

impl Helper {
    /// Its file name on the Host: named by the first 16 hex digits of its
    /// SHA-256, so each app version's helper sits beside older ones.
    pub(crate) fn file_name(&self) -> String {
        let hex: String = self.sha256[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        format!("sshastra-terminal-{hex}")
    }
}

/// The helper this build embeds for `arch`, if any. Its hash is computed
/// from the embedded bytes, so the hash the app trusts is that of the bytes
/// it uploads.
pub(crate) fn helper(arch: HelperArch) -> Option<&'static Helper> {
    static X86_64: OnceLock<Option<Helper>> = OnceLock::new();
    static AARCH64: OnceLock<Option<Helper>> = OnceLock::new();
    let (cell, bytes) = match arch {
        HelperArch::X86_64 => (&X86_64, embedded::X86_64),
        HelperArch::Aarch64 => (&AARCH64, embedded::AARCH64),
    };
    cell.get_or_init(|| {
        bytes.map(|bytes| Helper {
            bytes,
            sha256: Sha256::digest(bytes).into(),
        })
    })
    .as_ref()
}

/// Whether this build carries a helper for at least one architecture.
pub fn helper_included() -> bool {
    [HelperArch::X86_64, HelperArch::Aarch64]
        .into_iter()
        .any(|arch| helper(arch).is_some())
}

/// The SHA-256 of the helper this build embeds for `arch`, as lowercase hex.
pub fn helper_sha256(arch: HelperArch) -> Option<String> {
    helper(arch).map(|helper| helper.sha256.iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::DurableId;

    #[test]
    fn ids_are_sixteen_lowercase_hex_digits() {
        let id = DurableId::random();
        assert!(DurableId::try_from(id.to_string()).is_ok());
        assert_ne!(DurableId::random(), id);
        for bad in [
            "0123456789ABCDEF",
            "0123",
            "../../etc/passwd",
            "0123456789abcdeg",
        ] {
            assert!(DurableId::try_from(bad.to_owned()).is_err(), "{bad}");
        }
    }
}
