//! Hosts, the Groups that organise them, and the HostStore that keeps both: a
//! versioned JSON file in the app's config directory, replaced atomically on
//! every change. Credentials are never stored here.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::agent::AgentPermission;
use crate::forward::{ForwardDraft, ForwardId, ForwardKind, PortForward};
use crate::fs_util::write_atomically;
use crate::host_import::{ImportIssue, ParsedConfig};
use crate::proxy::HostProxy;
use crate::terminal::{normalize_login_commands, LoginCommand, TerminalBackspace, TerminalCharset};

mod batch;
mod bookmarks;
mod import_preview;
mod open_ssh;
mod port_knock;
mod synced;
mod terminal_options;
mod transfer;
pub use batch::HostTagChange;
pub use bookmarks::Bookmark;
pub use import_preview::{
    numbered_name, CandidateStatus, ImportCandidate, ImportChoices, ImportPreview, NameClash,
};
pub use open_ssh::{diff_open_ssh, OpenSshDiff, OpenSshReadReport, OpenSshSource};
pub use port_knock::{
    KnockPort, KnockProtocol, PortKnock, DEFAULT_KNOCK_DELAY_MS, MAX_KNOCK_DELAY_MS,
    MAX_KNOCK_PORTS,
};
pub(crate) use synced::decode_synced;
pub use terminal_options::{
    AltKey, EnvironmentVariable, HostTerminalOptions, TerminalDirectory, MAX_ENVIRONMENT_VARIABLES,
    MAX_IDLE_KEEPALIVE_SECONDS, MIN_IDLE_KEEPALIVE_SECONDS,
};
pub use transfer::{ImportSummary, EXPORT_FORMAT};

/// The file format version this build writes, to the store and to export
/// files. Bump it together with a migration step in [`migrate`], which reads
/// both.
pub(crate) const CURRENT_VERSION: u32 = 34;

/// The port a Host uses when neither it nor any of its Groups sets one.
pub const DEFAULT_PORT: u16 = 22;

const MAX_HOST_TAGS: usize = 10;
const MAX_TAG_LENGTH: usize = 32;

/// Identifies a Host across restarts and across the IPC boundary.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct HostId(String);

impl HostId {
    pub(crate) fn generate() -> Self {
        Self(uuid::Uuid::new_v4().to_string())
    }
}

impl From<String> for HostId {
    fn from(raw: String) -> Self {
        Self(raw)
    }
}

impl fmt::Display for HostId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// Identifies a Group across restarts and across the IPC boundary.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct GroupId(String);

impl GroupId {
    fn generate() -> Self {
        Self(uuid::Uuid::new_v4().to_string())
    }
}

impl From<String> for GroupId {
    fn from(raw: String) -> Self {
        Self(raw)
    }
}

impl fmt::Display for GroupId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// A user-defined folder in the Host list. `parent_id: None` is the top level.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: GroupId,
    pub name: String,
    pub parent_id: Option<GroupId>,
    /// Values for the Hosts inside this Group (and its Groups) that set none
    /// themselves. Added in version 26.
    #[serde(default, skip_serializing_if = "GroupDefaults::is_empty")]
    pub defaults: GroupDefaults,
}

/// What a Group gives the Hosts inside it, at any depth, that leave a field
/// unset: the nearest Group setting it wins, then the global settings. Each
/// field's "unset" is the Host's own: an empty user, port 0, no Jump host,
/// `HostProxy::Inherit`, no keepalive, no colour scheme, no Tags.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupDefaults {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump_host: Option<HostId>,
    #[serde(default, skip_serializing_if = "HostProxy::is_inherit")]
    pub proxy: HostProxy,
    /// `Some(0)` turns keepalives off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keepalive_seconds: Option<u32>,
    /// Opaque to the core, like `Host::terminal_scheme`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_scheme: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

impl GroupDefaults {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn normalize(self) -> Result<Self, HostStoreError> {
        let text =
            |value: Option<String>| value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        Ok(Self {
            user: text(self.user),
            port: self.port.filter(|port| *port != 0),
            jump_host: self.jump_host,
            proxy: self.proxy.normalize().map_err(HostStoreError::Invalid)?,
            keepalive_seconds: self.keepalive_seconds,
            terminal_scheme: text(self.terminal_scheme),
            tags: normalize_tags(&self.tags),
        })
    }
}

/// The Host fields a Group can give its Hosts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostDefault {
    User,
    Port,
    JumpHost,
    Proxy,
    KeepaliveSeconds,
    TerminalScheme,
    Tags,
}

/// A Host with every field it leaves unset filled in from its Groups and
/// the built-in defaults: what connecting and the UI use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedHost {
    #[serde(flatten)]
    pub host: Host,
    /// The fields filled in, each with the Group it came from (`None`: the
    /// built-in default, only for the port).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub inherited: BTreeMap<HostDefault, Option<GroupId>>,
}

/// How a Host authenticates. Secrets are asked for (or read from the system
/// keychain) at connect time, never stored in the Host.
///
/// A connect tries ssh-agent first, then the selected key files, password,
/// and keyboard-interactive as the server allows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostAuth {
    /// Try the default keys in the user's `.ssh` directory.
    Auto,
    /// No key file: agent, password, keyboard-interactive.
    Password,
    /// A private key file. A leading `~/` means the user's home directory.
    /// A passphrase is asked for when needed.
    Key { identity_file: PathBuf },
}

/// Stable identifiers for the built-in icons a user can choose for a Host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostIcon {
    Linux,
    Ubuntu,
    ArchLinux,
    AlpineLinux,
    LinuxMint,
    Nixos,
    Freebsd,
    Macos,
    Server,
    Database,
    Cloud,
    Router,
}

/// The recognised systems we store. Unknown is a completed detection with no usable result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DetectedOs {
    Linux,
    Debian,
    Ubuntu,
    ArchLinux,
    AlpineLinux,
    LinuxMint,
    Nixos,
    Freebsd,
    Macos,
    Unknown,
}

/// The ANSI hues a user can choose for a Host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostColor {
    Red,
    Green,
    Yellow,
    Blue,
    Magenta,
    Cyan,
}

/// A saved, named set of connection settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub id: HostId,
    pub name: String,
    /// User-defined labels, in the order they were added.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Absent when the Host uses its automatic icon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<HostIcon>,
    /// Absent until a detection has finished for this Host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_os: Option<DetectedOs>,
    /// Absent when the Host uses its automatic ANSI hue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<HostColor>,
    pub address: String,
    /// 0 leaves the port to the Host's Groups, else [`DEFAULT_PORT`] (from
    /// version 26; see [`ResolvedHost`]).
    #[serde(default)]
    pub port: u16,
    /// Empty leaves the user to the Host's Groups (from version 26).
    #[serde(default)]
    pub user: String,
    pub auth: HostAuth,
    /// With a selected identity, offer only its matching key from ssh-agent.
    #[serde(default)]
    pub identities_only: bool,
    /// Allow shells on this Host to forward the local SSH agent.
    #[serde(default)]
    pub forward_agent: bool,
    /// Show the windows of X11 programs in this Host's Terminals on this
    /// computer (trusted X11 forwarding, `ssh -Y`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forward_x11: bool,
    /// Offer older SSH algorithms as fallbacks for this Host.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_legacy_algorithms: bool,
    /// Open a Terminal on this Host when the app starts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub open_on_startup: bool,
    /// Agent access authorized locally for this saved Host.
    #[serde(
        default,
        deserialize_with = "AgentPermission::deserialize_saved",
        skip_serializing_if = "AgentPermission::is_off"
    )]
    pub agent_access: AgentPermission,
    /// Outbound proxy choice for this Host when it is the first TCP hop.
    #[serde(default, skip_serializing_if = "HostProxy::is_inherit")]
    pub proxy: HostProxy,
    /// Seconds between keepalives; `None` follows the global setting, `Some(0)` turns them off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keepalive_seconds: Option<u32>,
    /// Commands typed into every new Terminal shell once it is ready, in
    /// order (`terminal::LoginCommand`). Version 30 made the single command
    /// of older files the first item.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub post_login_commands: Vec<LoginCommand>,
    /// Character set for Terminal input and output; absent uses UTF-8.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_charset: Option<TerminalCharset>,
    /// Byte sent by the Terminal's Backspace key; absent uses DEL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_backspace: Option<TerminalBackspace>,
    /// The Jump host this Host is reached through, itself possibly behind
    /// another one. Absent in files written before Jump hosts existed.
    #[serde(default)]
    pub jump_host: Option<HostId>,
    /// The Terminal colour scheme for this Host (e.g. to mark production),
    /// overriding the global one. Opaque to the core: the UI owns the names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_scheme: Option<String>,
    /// Where a File panel on this Host opens the first time (a remote path,
    /// `~/x` allowed); `None` is the home directory. Added in version 5.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_directory: Option<String>,
    /// The Group the Host sits in; `None` is the top level. Changed only by
    /// moving the Host, never by the Host form.
    #[serde(default)]
    pub group_id: Option<GroupId>,
    /// Port forward rules, in the order the user added them. Changed only
    /// through [`HostStore::save_forward`] / [`HostStore::delete_forward`],
    /// never by the Host form.
    #[serde(default)]
    pub forwards: Vec<PortForward>,
    /// Saved directories, in the order added. Edited separately from HostDraft.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bookmarks: Vec<Bookmark>,
    /// Local link to the imported entry in the user's OpenSSH config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_ssh_source: Option<OpenSshSource>,
    /// New Terminals run under the Durable Terminal helper the app places in
    /// `~/.sshastra` on the Host (ADR 0004). Added in version 24.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub durable_terminal: bool,
    /// The answer kept for files a program on the Host offers to send
    /// through the Terminal (In-terminal transfer). Added in version 25.
    #[serde(
        default,
        skip_serializing_if = "InTerminalDownloads::is_ask",
        deserialize_with = "InTerminalDownloads::deserialize_saved"
    )]
    pub in_terminal_downloads: InTerminalDownloads,
    /// The user's free-text notes, searched with the Host list. Added in version 27.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub notes: String,
    /// Every File panel on this Host opens as the user `sudo` runs
    /// `sftp-server` as (Elevated file access, ADR 0005). Grants nothing by
    /// itself: `sudo` on the Host decides. Added in version 28.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub elevated_files: bool,
    /// Ports knocked on, in order, before this computer opens the SSH
    /// connection to the Host (only when it is the first hop, dialled
    /// directly, without a proxy). Added in version 33.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_knock: Option<PortKnock>,
    /// The Host's own Terminal options: start directory, `TERM`,
    /// environment variables, Delete and Alt keys (version 31), idle
    /// keepalive (version 32).
    #[serde(flatten)]
    pub terminal: HostTerminalOptions,
}

/// What happens when a program on a Host offers files to download through
/// the Terminal (`tsz`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InTerminalDownloads {
    /// Ask each time.
    #[default]
    Ask,
    Accept,
    Decline,
}

impl InTerminalDownloads {
    pub fn is_ask(&self) -> bool {
        *self == Self::Ask
    }

    /// The answer a Host keeps when it is copied, imported or exported:
    /// accepting is the user's own choice for that one Host.
    pub(crate) fn without_consent(self) -> Self {
        match self {
            Self::Accept => Self::Ask,
            other => other,
        }
    }

    // Only a recognized answer is kept; anything else asks.
    fn deserialize_saved<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        Ok(match serde_json::Value::deserialize(input)?.as_str() {
            Some("accept") => Self::Accept,
            Some("decline") => Self::Decline,
            _ => Self::Ask,
        })
    }
}

/// A Host's editable fields, as entered in the Host form.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostDraft {
    pub name: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<HostIcon>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<HostColor>,
    pub address: String,
    /// 0 (or absent) leaves the port to the Host's Groups.
    #[serde(default)]
    pub port: u16,
    /// Empty leaves the user to the Host's Groups.
    #[serde(default)]
    pub user: String,
    pub auth: HostAuth,
    /// With a selected identity, offer only its matching key from ssh-agent.
    #[serde(default)]
    pub identities_only: bool,
    /// Allow shells on this Host to forward the local SSH agent.
    #[serde(default)]
    pub forward_agent: bool,
    /// Show the windows of X11 programs in this Host's Terminals on this
    /// computer (trusted X11 forwarding, `ssh -Y`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forward_x11: bool,
    /// Offer older SSH algorithms as fallbacks for this Host.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_legacy_algorithms: bool,
    /// Open a Terminal on this Host when the app starts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub open_on_startup: bool,
    /// Agent access authorized locally for this saved Host.
    #[serde(default, skip_serializing_if = "AgentPermission::is_off")]
    pub agent_access: AgentPermission,
    /// Outbound proxy choice for this Host when it is the first TCP hop.
    #[serde(default, skip_serializing_if = "HostProxy::is_inherit")]
    pub proxy: HostProxy,
    /// Seconds between keepalives; `None` follows the global setting, `Some(0)` turns them off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keepalive_seconds: Option<u32>,
    /// Commands typed into every new Terminal shell once it is ready, in
    /// order (`terminal::LoginCommand`). Version 30 made the single command
    /// of older files the first item.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub post_login_commands: Vec<LoginCommand>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_charset: Option<TerminalCharset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_backspace: Option<TerminalBackspace>,
    #[serde(default)]
    pub jump_host: Option<HostId>,
    /// The Terminal colour scheme for this Host (e.g. to mark production),
    /// overriding the global one. Opaque to the core: the UI owns the names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_scheme: Option<String>,
    /// Where a File panel opens first; blank is the home directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_directory: Option<String>,
    /// New Terminals run as Durable Terminals.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub durable_terminal: bool,
    #[serde(
        default,
        skip_serializing_if = "InTerminalDownloads::is_ask",
        deserialize_with = "InTerminalDownloads::deserialize_saved"
    )]
    pub in_terminal_downloads: InTerminalDownloads,
    /// Free-text notes; blank keeps none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub notes: String,
    /// File panels open with Elevated file access.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub elevated_files: bool,
    /// Ports knocked on before connecting; absent or empty knocks on none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_knock: Option<PortKnock>,
    /// The Host's own Terminal options.
    #[serde(flatten)]
    pub terminal: HostTerminalOptions,
}

impl HostDraft {
    pub(crate) fn into_host(self, id: HostId) -> Result<Host, HostStoreError> {
        // The user and port may come from the Host's Groups: a Host with
        // none anywhere is refused when connecting ([`HostStore::jump_chain`]).
        let required = [("name", &self.name), ("address", &self.address)];
        if let Some((field, _)) = required.iter().find(|(_, v)| v.trim().is_empty()) {
            return Err(HostStoreError::Invalid(field));
        }
        let auth = match self.auth {
            HostAuth::Key { identity_file } => {
                let trimmed = identity_file.to_string_lossy().trim().to_owned();
                if trimmed.is_empty() {
                    return Err(HostStoreError::Invalid("identityFile"));
                }
                HostAuth::Key {
                    identity_file: PathBuf::from(trimmed),
                }
            }
            other => other,
        };
        Ok(Host {
            id,
            name: self.name.trim().to_owned(),
            tags: normalize_tags(&self.tags),
            icon: self.icon,
            detected_os: None,
            color: self.color,
            address: self.address.trim().to_owned(),
            port: self.port,
            user: self.user.trim().to_owned(),
            auth,
            identities_only: self.identities_only,
            forward_agent: self.forward_agent,
            forward_x11: self.forward_x11,
            allow_legacy_algorithms: self.allow_legacy_algorithms,
            open_on_startup: self.open_on_startup,
            agent_access: self.agent_access,
            proxy: self.proxy.normalize().map_err(HostStoreError::Invalid)?,
            keepalive_seconds: self.keepalive_seconds,
            post_login_commands: normalize_login_commands(self.post_login_commands),
            terminal_charset: self.terminal_charset,
            terminal_backspace: self.terminal_backspace,
            jump_host: self.jump_host,
            terminal_scheme: self
                .terminal_scheme
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            default_directory: self
                .default_directory
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            group_id: None,
            forwards: Vec::new(),
            bookmarks: Vec::new(),
            open_ssh_source: None,
            durable_terminal: self.durable_terminal,
            in_terminal_downloads: self.in_terminal_downloads,
            notes: self.notes.trim().to_owned(),
            elevated_files: self.elevated_files,
            port_knock: PortKnock::normalize(self.port_knock)?,
            terminal: self.terminal.normalize()?,
        })
    }
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    tags.iter()
        .map(|tag| {
            let tag = tag.trim();
            tag.char_indices()
                .nth(MAX_TAG_LENGTH)
                .map_or(tag, |(end, _)| tag[..end].trim_end())
        })
        .filter(|tag| !tag.is_empty() && seen.insert(tag.to_lowercase()))
        .take(MAX_HOST_TAGS)
        .map(str::to_owned)
        .collect()
}

#[derive(Debug, thiserror::Error)]
pub enum HostStoreError {
    #[error("could not access the host list at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("the host list file is damaged: {0}")]
    Corrupt(String),
    #[error("the host list was written by a newer sshastra (format version {0})")]
    UnsupportedVersion(u32),
    #[error("{0} is required")]
    Invalid(&'static str),
    #[error("no such host: {0}")]
    NotFound(HostId),
    #[error("a host with this id is already saved: {0}")]
    DuplicateId(HostId),
    #[error("no such group: {0}")]
    GroupNotFound(GroupId),
    #[error("no such Port forward: {0}")]
    ForwardNotFound(ForwardId),
    #[error("no such Bookmark")]
    BookmarkNotFound,
    #[error("a Bookmark requires a valid remote path")]
    InvalidBookmarkPath,
    #[error("{host} has reached the maximum number of Tags")]
    TagLimit { host: String },
    #[error("a group cannot move into itself or a group inside it")]
    InvalidMove,
    /// Following the Jump hosts leads back to where it started; the names
    /// along the loop, first and last the same.
    #[error("the jump hosts form a loop: {}", .0.join(" → "))]
    JumpHostCycle(Vec<String>),
    #[error("this host is the jump host of {by}")]
    InUseAsJumpHost { by: String },
    #[error("the Host's address, user, Jump host, proxy or sign-in was changed meanwhile")]
    ChangedMeanwhile,
}

impl HostStoreError {
    fn log_file_error(&self, operation: &str) {
        match self {
            Self::Io { source, .. } => {
                log::warn!("Host file {operation} failed: {:?}", source.kind())
            }
            Self::Corrupt(_) => log::warn!("Host file {operation} failed: corrupt"),
            Self::UnsupportedVersion(version) => {
                log::warn!("Host file {operation} failed: unsupported version {version}");
            }
            _ => {}
        }
    }
}

#[derive(Serialize)]
struct FileRef<'a> {
    /// [`EXPORT_FORMAT`] in export files; absent in the store's own file.
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<&'static str>,
    version: u32,
    groups: &'a [Group],
    hosts: &'a [Host],
}

#[derive(Deserialize)]
struct FileVersion {
    version: u32,
}

#[derive(Deserialize)]
struct FileV1 {
    hosts: Vec<Host>,
}

/// Versions 2, 4 and 5 (3 added `Host::forwards`, 4 `PortForward::auto_start`,
/// 5 `Host::default_directory`).
#[derive(Deserialize)]
struct FileV2 {
    groups: Vec<Group>,
    hosts: Vec<Host>,
}

/// A version 3 file: its Port forward rules have no `autoStart`.
#[derive(Deserialize)]
struct FileV3 {
    groups: Vec<Group>,
    hosts: Vec<serde_json::Value>,
}

/// Everything the HostStore keeps. Siblings are ordered by their position in
/// these lists.
#[derive(Clone, Default)]
struct Library {
    groups: Vec<Group>,
    hosts: Vec<Host>,
}

impl Library {
    fn check_group(&self, group: Option<&GroupId>) -> Result<(), HostStoreError> {
        match group {
            Some(id) if !self.groups.iter().any(|g| &g.id == id) => {
                Err(HostStoreError::GroupNotFound(id.clone()))
            }
            _ => Ok(()),
        }
    }

    fn host_mut(&mut self, id: &HostId) -> Result<&mut Host, HostStoreError> {
        self.hosts
            .iter_mut()
            .find(|h| &h.id == id)
            .ok_or_else(|| HostStoreError::NotFound(id.clone()))
    }

    fn group_index(&self, id: &GroupId) -> Result<usize, HostStoreError> {
        self.groups
            .iter()
            .position(|g| &g.id == id)
            .ok_or_else(|| HostStoreError::GroupNotFound(id.clone()))
    }

    fn import_group_path(&mut self, path: &[String]) -> Result<Option<GroupId>, HostStoreError> {
        let mut parent_id = None;
        for segment in path {
            let name = required_name(segment)?;
            let group = self
                .groups
                .iter()
                .find(|group| group.parent_id == parent_id && group.name == name);
            parent_id = Some(match group {
                Some(group) => group.id.clone(),
                None => {
                    let id = GroupId::generate();
                    self.groups.push(Group {
                        id: id.clone(),
                        name,
                        parent_id,
                        defaults: GroupDefaults::default(),
                    });
                    id
                }
            });
        }
        Ok(parent_id)
    }

    /// `id`, its parent, its parent's parent, ... up to the top level.
    fn ancestors_and_self<'a>(&'a self, id: &'a GroupId) -> impl Iterator<Item = &'a GroupId> {
        // Bounded by the Group count, so a damaged file with a parent cycle
        // cannot loop forever.
        std::iter::successors(Some(id), |current| {
            self.groups
                .iter()
                .find(|g| &g.id == *current)
                .and_then(|g| g.parent_id.as_ref())
        })
        .take(self.groups.len() + 1)
    }

    /// `host`'s Groups, its own first, then outwards.
    fn groups_of<'a>(&'a self, host: &'a Host) -> Vec<&'a Group> {
        host.group_id
            .iter()
            .flat_map(|id| self.ancestors_and_self(id))
            .filter_map(|id| self.groups.iter().find(|g| &g.id == id))
            .collect()
    }

    /// `host`'s Groups, its own first, then outwards, using a pre-indexed map.
    fn groups_of_indexed<'a>(
        &'a self,
        host: &'a Host,
        by_id: &std::collections::HashMap<&'a GroupId, &'a Group>,
    ) -> Vec<&'a Group> {
        let mut out = Vec::new();
        let mut current = host.group_id.as_ref();
        let limit = self.groups.len() + 1;
        while let Some(id) = current {
            if out.len() >= limit {
                break;
            }
            let Some(&group) = by_id.get(id) else {
                break;
            };
            out.push(group);
            current = group.parent_id.as_ref();
        }
        out
    }

    fn groups_by_id(&self) -> std::collections::HashMap<&GroupId, &Group> {
        self.groups.iter().map(|g| (&g.id, g)).collect()
    }

    /// Fills in what `host` leaves unset from its Groups, nearest first, and
    /// the built-in defaults. A Group's Jump host never applies to itself.
    fn resolve(&self, host: &Host) -> ResolvedHost {
        let groups = self.groups_of(host);
        Self::resolve_with_groups(host, &groups)
    }

    fn resolve_indexed(
        &self,
        host: &Host,
        by_id: &std::collections::HashMap<&GroupId, &Group>,
    ) -> ResolvedHost {
        let groups = self.groups_of_indexed(host, by_id);
        Self::resolve_with_groups(host, &groups)
    }

    fn resolve_with_groups(host: &Host, groups: &[&Group]) -> ResolvedHost {
        fn nearest<T>(
            groups: &[&Group],
            pick: impl Fn(&GroupDefaults) -> Option<T>,
        ) -> Option<(T, GroupId)> {
            groups
                .iter()
                .find_map(|g| pick(&g.defaults).map(|value| (value, g.id.clone())))
        }
        let mut resolved = host.clone();
        let mut inherited = BTreeMap::new();
        let mut take = |field: HostDefault, from: GroupId| {
            inherited.insert(field, Some(from));
        };
        if resolved.user.trim().is_empty() {
            if let Some((user, from)) = nearest(groups, |d| d.user.clone()) {
                resolved.user = user;
                take(HostDefault::User, from);
            }
        }
        if resolved.port == 0 {
            match nearest(groups, |d| d.port) {
                Some((port, from)) => {
                    resolved.port = port;
                    take(HostDefault::Port, from);
                }
                None => resolved.port = DEFAULT_PORT,
            }
        }
        if resolved.jump_host.is_none() {
            if let Some((jump, from)) = nearest(groups, |d| d.jump_host.clone()) {
                if jump != host.id {
                    resolved.jump_host = Some(jump);
                    take(HostDefault::JumpHost, from);
                }
            }
        }
        if resolved.proxy.is_inherit() {
            if let Some((proxy, from)) =
                nearest(groups, |d| (!d.proxy.is_inherit()).then(|| d.proxy.clone()))
            {
                resolved.proxy = proxy;
                take(HostDefault::Proxy, from);
            }
        }
        if resolved.keepalive_seconds.is_none() {
            if let Some((seconds, from)) = nearest(groups, |d| d.keepalive_seconds) {
                resolved.keepalive_seconds = Some(seconds);
                take(HostDefault::KeepaliveSeconds, from);
            }
        }
        if resolved.terminal_scheme.is_none() {
            if let Some((scheme, from)) = nearest(groups, |d| d.terminal_scheme.clone()) {
                resolved.terminal_scheme = Some(scheme);
                take(HostDefault::TerminalScheme, from);
            }
        }
        if resolved.tags.is_empty() {
            if let Some((tags, from)) =
                nearest(groups, |d| (!d.tags.is_empty()).then(|| d.tags.clone()))
            {
                resolved.tags = tags;
                take(HostDefault::Tags, from);
            }
        }
        if host.port == 0 && !inherited.contains_key(&HostDefault::Port) {
            inherited.insert(HostDefault::Port, None);
        }
        ResolvedHost {
            host: resolved,
            inherited,
        }
    }

    /// Every Host's route resolves: no missing or looping Jump hosts, also
    /// through Group defaults.
    fn check_routes(&self) -> Result<(), HostStoreError> {
        for host in &self.hosts {
            chain(self, &host.id)?;
        }
        Ok(())
    }
}

/// Inserts `item` as the `index`-th of its siblings in `items` (those for
/// which `same_parent(sibling, item)` holds), or right after the last one.
fn insert_among_siblings<T>(
    items: &mut Vec<T>,
    item: T,
    index: usize,
    same_parent: impl Fn(&T, &T) -> bool,
) {
    let mut siblings = items
        .iter()
        .enumerate()
        .filter(|(_, other)| same_parent(other, &item))
        .map(|(i, _)| i);
    let at = match siblings.nth(index) {
        Some(at) => at,
        None => items
            .iter()
            .rposition(|other| same_parent(other, &item))
            .map_or(items.len(), |last| last + 1),
    };
    items.insert(at, item);
}

/// The whole Host list: every Group and Host, siblings in display order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTree {
    pub groups: Vec<Group>,
    pub hosts: Vec<Host>,
}

/// The Host list as the UI shows it: every Host resolved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTreeView {
    pub groups: Vec<Group>,
    pub hosts: Vec<ResolvedHost>,
}

/// What [`HostStore::import_config`] did, by Host name.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: Vec<String>,
    /// Already saved under that name: left as they are.
    pub skipped: Vec<String>,
    /// What could not be imported (or only in part), and why.
    pub issues: Vec<ImportIssue>,
    /// Local shell commands assigned to newly imported Hosts.
    pub proxy_commands: Vec<ImportedProxyCommand>,
    /// Imported under a free name because theirs was taken.
    pub renamed: Vec<RenamedHost>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RenamedHost {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImportedProxyCommand {
    pub host: String,
    pub command: String,
}

/// Saved Hosts and Groups, in the order the user arranged them.
pub struct HostStore {
    path: PathBuf,
    library: Library,
    detecting_os: HashSet<HostId>,
    generation: u64,
}

impl HostStore {
    /// Loads the store at `path`, or starts empty if the file does not exist.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, HostStoreError> {
        let path = path.into();
        let library = match fs::read_to_string(&path) {
            Ok(text) => migrate(&text),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Library::default()),
            Err(source) => Err(HostStoreError::Io {
                path: path.clone(),
                source,
            }),
        }
        .inspect_err(|error| error.log_file_error("read"))?;
        Ok(Self {
            path,
            library,
            detecting_os: HashSet::new(),
            generation: 0,
        })
    }

    /// Counts the saves since the store was opened, so that a sync round can
    /// tell whether the Hosts changed while it ran.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn list(&self) -> &[Host] {
        &self.library.hosts
    }

    pub fn groups(&self) -> &[Group] {
        &self.library.groups
    }

    pub fn tree(&self) -> HostTree {
        HostTree {
            groups: self.library.groups.clone(),
            hosts: self.library.hosts.clone(),
        }
    }

    pub fn get(&self, id: &HostId) -> Option<&Host> {
        self.library.hosts.iter().find(|h| &h.id == id)
    }

    /// Host `id` with the values it leaves to its Groups filled in.
    pub fn resolve(&self, id: &HostId) -> Result<ResolvedHost, HostStoreError> {
        Ok(self.library.resolve(find_host(&self.library.hosts, id)?))
    }

    /// Every Host, resolved, in list order.
    pub fn resolved_hosts(&self) -> Vec<Host> {
        let by_id = self.library.groups_by_id();
        self.library
            .hosts
            .iter()
            .map(|host| self.library.resolve_indexed(host, &by_id).host)
            .collect()
    }

    /// [`HostStore::tree`] with every Host resolved.
    pub fn view(&self) -> HostTreeView {
        let by_id = self.library.groups_by_id();
        HostTreeView {
            groups: self.library.groups.clone(),
            hosts: self
                .library
                .hosts
                .iter()
                .map(|host| self.library.resolve_indexed(host, &by_id))
                .collect(),
        }
    }

    /// Reserves the one probe for a saved Host while its result is still absent.
    pub fn begin_os_detection(&mut self, id: &HostId, enabled: bool) -> bool {
        enabled
            && self.get(id).is_some_and(|host| host.detected_os.is_none())
            && self.detecting_os.insert(id.clone())
    }

    /// Records the result on the current Host, preserving edits made during the probe.
    pub fn finish_os_detection(
        &mut self,
        id: &HostId,
        detected_os: DetectedOs,
    ) -> Result<bool, HostStoreError> {
        if !self.detecting_os.remove(id) || self.get(id).is_none() {
            return Ok(false);
        }
        let mut library = self.library.clone();
        library.host_mut(id)?.detected_os = Some(detected_os);
        self.save(library)?;
        Ok(true)
    }

    /// Clears the cached result so this Host can be detected again.
    pub fn clear_os_detection(&mut self, id: &HostId) -> Result<bool, HostStoreError> {
        let host = self
            .get(id)
            .ok_or_else(|| HostStoreError::NotFound(id.clone()))?;
        if host.detected_os.is_none() {
            return Ok(false);
        }
        let mut library = self.library.clone();
        library.host_mut(id)?.detected_os = None;
        self.save(library)?;
        Ok(true)
    }

    /// Keeps `answer` for In-terminal downloads from Host `id`, as the user
    /// chose when asked (the Host form changes it back).
    pub fn remember_in_terminal_downloads(
        &mut self,
        id: &HostId,
        answer: InTerminalDownloads,
    ) -> Result<(), HostStoreError> {
        let mut library = self.library.clone();
        library.host_mut(id)?.in_terminal_downloads = answer;
        self.save(library)
    }

    /// Offers legacy algorithms to Host `id` from its next connect: the fix
    /// a negotiation failure offers (`ConnectError::NoCommonAlgorithm`).
    pub fn allow_legacy_algorithms(&mut self, id: &HostId) -> Result<(), HostStoreError> {
        let mut library = self.library.clone();
        library.host_mut(id)?.allow_legacy_algorithms = true;
        self.save(library)
    }

    /// Signs in to Host `id` with this key file and no other key, once Key
    /// sign-in setup found that the server accepts it (`ssh::key_setup`).
    /// `checked` is the [`Self::jump_chain`] that was tried: a Host that leads
    /// elsewhere by now, or signs in another way, is left alone.
    pub fn use_key_file(
        &mut self,
        id: &HostId,
        identity_file: PathBuf,
        checked: &[Host],
    ) -> Result<(), HostStoreError> {
        let now = self.jump_chain(id)?;
        let hop = |host: &Host| {
            let Host { address, user, .. } = host.clone();
            (address, host.port, user, host.proxy.clone())
        };
        if !now.iter().map(hop).eq(checked.iter().map(hop))
            || now.last().map(|host| &host.auth) != checked.last().map(|host| &host.auth)
        {
            return Err(HostStoreError::ChangedMeanwhile);
        }
        let mut library = self.library.clone();
        let host = library.host_mut(id)?;
        host.auth = HostAuth::Key { identity_file };
        host.identities_only = true;
        self.save(library)
    }

    /// The hops to reach Host `id`, each resolved: its outermost Jump host
    /// first, the Host itself last (just `[host]` without a Jump host). A hop
    /// with no user, neither its own nor from a Group, is `Invalid("user")`.
    pub fn jump_chain(&self, id: &HostId) -> Result<Vec<Host>, HostStoreError> {
        with_users(chain(&self.library, id)?)
    }

    /// The hops for an unsaved draft. An edited Host keeps its id so the same
    /// loop check applies if one of its proposed Jump hosts leads back to it,
    /// and its Group; a new one takes the defaults of `group`.
    pub fn draft_jump_chain(
        &self,
        id: Option<HostId>,
        draft: HostDraft,
        group: Option<GroupId>,
    ) -> Result<Vec<Host>, HostStoreError> {
        let group = match id.as_ref().and_then(|id| self.get(id)) {
            Some(saved) => saved.group_id.clone(),
            None => group,
        };
        let mut host = draft.into_host(id.unwrap_or_else(HostId::generate))?;
        host.group_id = group;
        with_users(chain_from(&self.library, host)?)
    }

    /// Adds a Host with a fresh or previously allocated identity, then saves.
    pub fn insert(&mut self, id: HostId, draft: HostDraft) -> Result<Host, HostStoreError> {
        if self.get(&id).is_some() {
            return Err(HostStoreError::DuplicateId(id));
        }
        let host = draft.into_host(id)?;
        let mut library = self.library.clone();
        library.hosts.push(host.clone());
        chain(&library, &host.id)?;
        self.save(library)?;
        Ok(host)
    }

    /// Adds a new Host as the last one in `group` (`None`: the top level).
    pub fn create(
        &mut self,
        draft: HostDraft,
        group: Option<GroupId>,
    ) -> Result<Host, HostStoreError> {
        let mut library = self.library.clone();
        library.check_group(group.as_ref())?;
        let host = Host {
            group_id: group,
            ..draft.into_host(HostId::generate())?
        };
        insert_among_siblings(&mut library.hosts, host.clone(), usize::MAX, |a, b| {
            a.group_id == b.group_id
        });
        chain(&library, &host.id)?;
        self.save(library)?;
        Ok(host)
    }

    /// Replaces Group `id`'s defaults (blank values dropped), then saves.
    /// Refused if a Jump host is not saved or the Jump hosts would loop.
    pub fn set_group_defaults(
        &mut self,
        id: &GroupId,
        defaults: GroupDefaults,
    ) -> Result<Group, HostStoreError> {
        let defaults = defaults.normalize()?;
        let mut library = self.library.clone();
        let at = library.group_index(id)?;
        if let Some(jump) = &defaults.jump_host {
            find_host(&library.hosts, jump)?;
        }
        library.groups[at].defaults = defaults;
        let group = library.groups[at].clone();
        library.check_routes()?;
        self.save(library)?;
        Ok(group)
    }

    /// Adds a Host (`id: None`) or replaces the one with `id`, then saves.
    pub fn upsert(&mut self, id: Option<HostId>, draft: HostDraft) -> Result<Host, HostStoreError> {
        let Some(id) = id else {
            return self.insert(HostId::generate(), draft);
        };
        let mut library = self.library.clone();
        let slot = library.host_mut(&id)?;
        let host = Host {
            group_id: slot.group_id.clone(),
            forwards: std::mem::take(&mut slot.forwards),
            bookmarks: std::mem::take(&mut slot.bookmarks),
            detected_os: slot.detected_os,
            open_ssh_source: slot.open_ssh_source.take(),
            ..draft.into_host(id)?
        };
        *slot = host.clone();
        chain(&library, &host.id)?;
        self.save(library)?;
        Ok(host)
    }

    pub fn delete(&mut self, id: &HostId) -> Result<(), HostStoreError> {
        self.delete_selection(std::slice::from_ref(id))
    }

    /// Adds a Port forward rule to Host `host` (`id: None`, at the end) or
    /// replaces its rule `id`, then saves.
    pub fn save_forward(
        &mut self,
        host: &HostId,
        id: Option<ForwardId>,
        draft: ForwardDraft,
    ) -> Result<PortForward, HostStoreError> {
        let mut library = self.library.clone();
        let forwards = &mut library.host_mut(host)?.forwards;
        let forward = match id {
            None => {
                let forward = draft
                    .into_forward(ForwardId::generate())
                    .map_err(HostStoreError::Invalid)?;
                forwards.push(forward.clone());
                forward
            }
            Some(id) => {
                let slot = forwards
                    .iter_mut()
                    .find(|f| f.id == id)
                    .ok_or_else(|| HostStoreError::ForwardNotFound(id.clone()))?;
                *slot = draft.into_forward(id).map_err(HostStoreError::Invalid)?;
                slot.clone()
            }
        };
        self.save(library)?;
        Ok(forward)
    }

    /// Removes Host `host`'s Port forward rule `id`, then saves.
    pub fn delete_forward(&mut self, host: &HostId, id: &ForwardId) -> Result<(), HostStoreError> {
        let mut library = self.library.clone();
        let forwards = &mut library.host_mut(host)?.forwards;
        let before = forwards.len();
        forwards.retain(|f| &f.id != id);
        if forwards.len() == before {
            return Err(HostStoreError::ForwardNotFound(id.clone()));
        }
        self.save(library)
    }

    /// Adds parsed Hosts and their Groups in one save. A Host whose name is
    /// already taken is skipped, and a Jump host named after a saved Host is that Host.
    pub fn import_config(&mut self, parsed: ParsedConfig) -> Result<ImportReport, HostStoreError> {
        let choices = ImportChoices::all(&parsed);
        self.import_chosen(parsed, &choices)
    }

    /// What importing `parsed` would offer, against the Hosts saved now.
    pub fn preview_import(&self, parsed: &ParsedConfig) -> ImportPreview {
        import_preview::preview(&self.library, parsed, false)
    }

    /// Adds the entries of `parsed` that `choices` checks, and the Jump hosts
    /// of `parsed` they need, in one save. A name already taken is skipped or
    /// numbered as `choices.clash` says.
    pub fn import_chosen(
        &mut self,
        parsed: ParsedConfig,
        choices: &ImportChoices,
    ) -> Result<ImportReport, HostStoreError> {
        let mut library = self.library.clone();
        let report = Self::add_config(&mut library, parsed, false, choices)?;
        self.save(library)?;
        Ok(report)
    }

    fn add_config(
        library: &mut Library,
        parsed: ParsedConfig,
        open_ssh: bool,
        choices: &ImportChoices,
    ) -> Result<ImportReport, HostStoreError> {
        let plan = import_preview::Plan::new(library, &parsed.hosts, open_ssh);
        let included = plan.included(choices);
        let issue_hosts = parsed.issue_hosts();
        let mut report = ImportReport {
            // Issues of the entries left unchecked are not part of the import.
            issues: parsed
                .issues
                .into_iter()
                .zip(issue_hosts)
                .filter(|(_, host)| host.is_none_or(|host| choices.selected.contains(&host)))
                .map(|(issue, _)| issue)
                .collect(),
            ..ImportReport::default()
        };
        let saved: HashMap<String, HostId> = library
            .hosts
            .iter()
            .map(|h| (h.name.clone(), h.id.clone()))
            .collect();
        let source_ids = open_ssh.then(|| open_ssh::source_ids(&library.hosts));
        let mut taken: HashSet<String> = saved
            .keys()
            .cloned()
            .chain(parsed.hosts.iter().map(|entry| entry.name.clone()))
            .collect();
        let mut file_ids: HashMap<usize, HostId> = HashMap::new();
        let mut added = Vec::new();
        for (index, entry) in parsed.hosts.into_iter().enumerate() {
            if !included.contains(&index) {
                if choices.selected.contains(&index) {
                    report.skipped.push(entry.name);
                }
                continue;
            }
            let id = HostId::generate();
            file_ids.insert(index, id.clone());
            added.push((index, id, entry));
        }
        let mut imported_ids = Vec::new();
        for (index, id, entry) in added {
            let jump_host = entry.jump_host.as_ref().and_then(|name| {
                plan.jump_index[index]
                    .and_then(|jump| file_ids.get(&jump))
                    .or_else(|| {
                        source_ids
                            .as_ref()
                            .and_then(|sources| sources.get(&name.to_ascii_lowercase()))
                    })
                    .or_else(|| saved.get(name))
                    .cloned()
            });
            let previous = open_ssh.then(|| entry.clone());
            let name = if plan.status[index] == import_preview::CandidateStatus::NameTaken {
                let free = numbered_name(&entry.name, |name| taken.contains(name));
                taken.insert(free.clone());
                report.renamed.push(RenamedHost {
                    from: entry.name.clone(),
                    to: free.clone(),
                });
                free
            } else {
                entry.name.clone()
            };
            let auth = open_ssh::config_auth(entry.identity_file);
            let mut host = HostDraft {
                name: name.clone(),
                tags: Vec::new(),
                icon: None,
                color: None,
                address: entry.address,
                port: entry.port,
                user: entry.user,
                auth,
                identities_only: entry.identities_only,
                forward_agent: entry.forward_agent,
                forward_x11: entry.forward_x11,
                allow_legacy_algorithms: false,
                open_on_startup: false,
                agent_access: AgentPermission::Off,
                proxy: entry
                    .proxy_command
                    .map(HostProxy::ProxyCommand)
                    .unwrap_or_default(),
                keepalive_seconds: entry.keepalive_seconds,
                post_login_commands: Vec::new(),
                terminal_charset: None,
                terminal_backspace: None,
                jump_host,
                terminal_scheme: None,
                default_directory: None,
                durable_terminal: false,
                in_terminal_downloads: Default::default(),
                notes: String::new(),
                elevated_files: false,
                port_knock: None,
                terminal: Default::default(),
            }
            .into_host(id)?;
            host.group_id = library.import_group_path(&entry.group_path)?;
            for draft in entry.forwards {
                host.forwards.push(
                    draft
                        .into_forward(ForwardId::generate())
                        .map_err(HostStoreError::Invalid)?,
                );
            }
            host.open_ssh_source = previous.map(|entry| OpenSshSource::new(entry, &host.forwards));
            if let HostProxy::ProxyCommand(command) = &host.proxy {
                report.proxy_commands.push(ImportedProxyCommand {
                    host: host.name.clone(),
                    command: command.clone(),
                });
            }
            imported_ids.push(host.id.clone());
            library.hosts.push(host);
            report.imported.push(name);
        }
        for id in &imported_ids {
            chain(library, id)?;
        }
        Ok(report)
    }

    /// Adds a Group at the end of `parent` (`None`: the top level).
    pub fn create_group(
        &mut self,
        name: &str,
        parent: Option<GroupId>,
    ) -> Result<Group, HostStoreError> {
        let mut library = self.library.clone();
        library.check_group(parent.as_ref())?;
        let group = Group {
            id: GroupId::generate(),
            name: required_name(name)?,
            parent_id: parent,
            defaults: GroupDefaults::default(),
        };
        library.groups.push(group.clone());
        self.save(library)?;
        Ok(group)
    }

    /// Saves a copy of a Host under a new id and `name`, right after the
    /// original in the same Group.
    pub fn duplicate_host(&mut self, id: &HostId, name: &str) -> Result<Host, HostStoreError> {
        let mut library = self.library.clone();
        let at = library
            .hosts
            .iter()
            .position(|h| &h.id == id)
            .ok_or_else(|| HostStoreError::NotFound(id.clone()))?;
        // A new Host must be opted in separately before any Terminal can be shared.
        let mut copy = Host {
            id: HostId::generate(),
            name: required_name(name)?,
            detected_os: None,
            agent_access: AgentPermission::Off,
            open_ssh_source: None,
            in_terminal_downloads: library.hosts[at].in_terminal_downloads.without_consent(),
            ..library.hosts[at].clone()
        };
        for forward in &mut copy.forwards {
            forward.id = ForwardId::generate();
        }
        library.hosts.insert(at + 1, copy.clone());
        self.save(library)?;
        Ok(copy)
    }

    pub fn rename_group(&mut self, id: &GroupId, name: &str) -> Result<Group, HostStoreError> {
        let mut library = self.library.clone();
        let at = library.group_index(id)?;
        library.groups[at].name = required_name(name)?;
        let group = library.groups[at].clone();
        self.save(library)?;
        Ok(group)
    }

    /// Deletes a Group. Its Hosts and Groups are kept: they move up into the
    /// deleted Group's parent.
    pub fn delete_group(&mut self, id: &GroupId) -> Result<(), HostStoreError> {
        let mut library = self.library.clone();
        let at = library.group_index(id)?;
        let parent = library.groups.remove(at).parent_id;
        for group in library
            .groups
            .iter_mut()
            .filter(|g| g.parent_id.as_ref() == Some(id))
        {
            group.parent_id = parent.clone();
        }
        for host in library
            .hosts
            .iter_mut()
            .filter(|h| h.group_id.as_ref() == Some(id))
        {
            host.group_id = parent.clone();
        }
        library.check_routes()?;
        self.save(library)
    }

    /// Moves a Host into `group` (`None`: the top level) as its `index`-th
    /// Host; an index past the end places it last.
    pub fn move_host(
        &mut self,
        id: &HostId,
        group: Option<GroupId>,
        index: usize,
    ) -> Result<(), HostStoreError> {
        let mut library = self.library.clone();
        library.check_group(group.as_ref())?;
        let from = library
            .hosts
            .iter()
            .position(|h| &h.id == id)
            .ok_or_else(|| HostStoreError::NotFound(id.clone()))?;
        let mut host = library.hosts.remove(from);
        host.group_id = group;
        insert_among_siblings(&mut library.hosts, host, index, |a, b| {
            a.group_id == b.group_id
        });
        library.check_routes()?;
        self.save(library)
    }

    /// Moves a Group, with everything in it, under `parent` (`None`: the top
    /// level) as its `index`-th Group; an index past the end places it last.
    pub fn move_group(
        &mut self,
        id: &GroupId,
        parent: Option<GroupId>,
        index: usize,
    ) -> Result<(), HostStoreError> {
        let mut library = self.library.clone();
        library.check_group(parent.as_ref())?;
        let from = library.group_index(id)?;
        if let Some(target) = &parent {
            if library.ancestors_and_self(target).any(|g| g == id) {
                return Err(HostStoreError::InvalidMove);
            }
        }
        let mut group = library.groups.remove(from);
        group.parent_id = parent;
        insert_among_siblings(&mut library.groups, group, index, |a, b| {
            a.parent_id == b.parent_id
        });
        library.check_routes()?;
        self.save(library)
    }

    /// Writes `library` and only then adopts it, so memory never runs ahead
    /// of the file.
    fn save(&mut self, library: Library) -> Result<(), HostStoreError> {
        let json = serde_json::to_vec_pretty(&FileRef {
            format: None,
            version: CURRENT_VERSION,
            groups: &library.groups,
            hosts: &library.hosts,
        })
        .map_err(|e| HostStoreError::Corrupt(e.to_string()))
        .inspect_err(|error| error.log_file_error("serialize"))?;
        write_atomically(&self.path, &json)
            .map_err(|source| HostStoreError::Io {
                path: self.path.clone(),
                source,
            })
            .inspect_err(|error| error.log_file_error("write"))?;
        self.library = library;
        self.generation += 1;
        Ok(())
    }
}

fn required_name(name: &str) -> Result<String, HostStoreError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(HostStoreError::Invalid("name"));
    }
    Ok(name.to_owned())
}

/// Follows `id`'s Jump hosts outwards, each hop resolved; see
/// [`HostStore::jump_chain`].
fn chain(library: &Library, id: &HostId) -> Result<Vec<Host>, HostStoreError> {
    chain_from(library, find_host(&library.hosts, id)?.clone())
}

fn with_users(hops: Vec<Host>) -> Result<Vec<Host>, HostStoreError> {
    if hops.iter().any(|hop| hop.user.trim().is_empty()) {
        return Err(HostStoreError::Invalid("user"));
    }
    Ok(hops)
}

fn find_host<'a>(hosts: &'a [Host], id: &HostId) -> Result<&'a Host, HostStoreError> {
    hosts
        .iter()
        .find(|h| &h.id == id)
        .ok_or_else(|| HostStoreError::NotFound(id.clone()))
}

fn chain_from(library: &Library, host: Host) -> Result<Vec<Host>, HostStoreError> {
    let mut hops = vec![library.resolve(&host).host];
    while let Some(next) = &hops[hops.len() - 1].jump_host {
        if let Some(start) = hops.iter().position(|h| &h.id == next) {
            let mut names: Vec<String> = hops[start..].iter().map(|h| h.name.clone()).collect();
            names.push(hops[start].name.clone());
            return Err(HostStoreError::JumpHostCycle(names));
        }
        hops.push(library.resolve(find_host(&library.hosts, next)?).host);
    }
    hops.reverse();
    Ok(hops)
}

/// Reads any supported version of the store file or an export file into the
/// current model.
fn migrate(text: &str) -> Result<Library, HostStoreError> {
    let corrupt = |e: serde_json::Error| HostStoreError::Corrupt(e.to_string());
    let FileVersion { version } = serde_json::from_str(text).map_err(corrupt)?;
    let mut library = match version {
        // v1 had no Groups: every Host sits at the top level.
        1 => Ok(Library {
            groups: Vec::new(),
            hosts: serde_json::from_str::<FileV1>(text).map_err(corrupt)?.hosts,
        }),
        // v3 added Port forwards on Hosts, each with `autoStart` (off) in v4.
        3 => {
            let FileV3 { groups, mut hosts } = serde_json::from_str(text).map_err(corrupt)?;
            for host in &mut hosts {
                let rules = host.get_mut("forwards").and_then(|f| f.as_array_mut());
                for rule in rules.into_iter().flatten() {
                    if let Some(rule) = rule.as_object_mut() {
                        rule.insert("autoStart".into(), false.into());
                    }
                }
            }
            let hosts = serde_json::from_value(hosts.into()).map_err(corrupt)?;
            Ok(Library { groups, hosts })
        }
        // v2 Hosts have no Port forwards, which `Host::forwards` defaults to.
        // v2-v4 have no default directory (`None`: home). v6 adds `Auto`
        // without changing how older authentication choices are read. v7
        // adds IdentitiesOnly, which defaults to off in older files. v8
        // adds ForwardAgent. v9 adds a keepalive interval; older Hosts omit
        // it and inherit the global one via Host's serde default. v10
        // adds a command sent after each shell opens. v11 adds the Terminal
        // character set and Backspace byte, defaulting to UTF-8 and DEL.
        // v12 adds outbound proxies; older Hosts inherit the global setting.
        // v13 adds a local shell command as an outbound proxy choice. v14
        // adds Tags; older Hosts default to an empty list. v15 adds an
        // optional icon; older Hosts use the automatic icon via serde default.
        // v16 adds an optional ANSI hue with the same automatic default.
        // v17 stores the detected OS, v18 adds legacy algorithm opt-in, and
        // v19 adds Bookmarks. Older Hosts default to an empty Bookmark list.
        // v20 adds startup connections, off by default. v21 adds HTTP
        // CONNECT Port forwards without changing existing rules.
        // v22 adds local Agent access permissions, off by default.
        // v23 adds the local OpenSSH config source, absent by default.
        // v24 adds Durable Terminals, off by default.
        // v25 adds the kept answer for In-terminal downloads, ask by default.
        // v26 adds Group defaults; older Groups have none, and every older
        // Host sets its own user and port. v27 adds Host notes, empty when absent.
        // v28 adds Elevated file access, off by default. v29 adds on-demand
        // Port forwards, off by default.
        2 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21
        | 22 | 23 | 24 | 25 | 26 | 27 | 28 | 29 => {
            let FileV3 { groups, mut hosts } = serde_json::from_str(text).map_err(corrupt)?;
            for host in hosts.iter_mut().filter_map(|host| host.as_object_mut()) {
                // v10 added one post-login command; v30 made it a list. An
                // extra field in an older file was never configured to run.
                host.remove("postLoginCommands");
                let command = host.remove("postLoginCommand");
                let command = command
                    .as_ref()
                    .and_then(|c| c.as_str())
                    .filter(|_| version >= 10);
                if let Some(command) = command {
                    host.insert(
                        "postLoginCommands".into(),
                        serde_json::json!([{ "command": command }]),
                    );
                }
            }
            let hosts = serde_json::from_value(hosts.into()).map_err(corrupt)?;
            Ok(Library { groups, hosts })
        }
        // v31 adds the Host's own Terminal options, unset by default; v32
        // idle keepalive, off by default; v33 port knocking, none by default;
        // v34 X11 forwarding, off by default.
        30..=33 | CURRENT_VERSION => {
            let FileV2 { groups, hosts } = serde_json::from_str(text).map_err(corrupt)?;
            Ok(Library { groups, hosts })
        }
        other => Err(HostStoreError::UnsupportedVersion(other)),
    }?;
    if version < 8 {
        // An extra field in an older file did not authorize forwarding.
        for host in &mut library.hosts {
            host.forward_agent = false;
        }
    }
    if version < 10 {
        // An extra field in an older file was never configured to run.
        for host in &mut library.hosts {
            host.post_login_commands.clear();
        }
    }
    if version < 13 {
        // An older file could not authorize running a ProxyCommand.
        for host in &mut library.hosts {
            if version < 12 || matches!(host.proxy, HostProxy::ProxyCommand(_)) {
                host.proxy = HostProxy::Inherit;
            }
        }
    }
    for host in &mut library.hosts {
        // A field unknown to the original schema could not record consent.
        if version < 18 {
            host.allow_legacy_algorithms = false;
        }
        if version < 20 {
            host.open_on_startup = false;
        }
        if version < 21
            && host
                .forwards
                .iter()
                .any(|rule| matches!(rule.kind, ForwardKind::Http { .. }))
        {
            return Err(HostStoreError::Corrupt(
                "HTTP Port forwards require format version 21".into(),
            ));
        }
        if version < 22 {
            host.agent_access = AgentPermission::Off;
        }
        if version < 23 {
            host.open_ssh_source = None;
        }
        // Placing files on the Host needs the user's own choice.
        if version < 24 {
            host.durable_terminal = false;
        }
        // Nor could it record an answer for downloads.
        if version < 25 {
            host.in_terminal_downloads = InTerminalDownloads::Ask;
        }
        // Nor ask for sudo on the user's behalf.
        if version < 28 {
            host.elevated_files = false;
        }
        if version < 29 {
            for rule in &mut host.forwards {
                rule.on_demand = false;
            }
        }
        // An extra field in an older file was never set in the Host editor.
        if version < 31 {
            host.terminal = HostTerminalOptions::default();
        }
        if version < 32 {
            host.terminal.idle_keepalive_seconds = None;
        }
        if version < 33 {
            host.port_knock = None;
        }
        // Programs on the Host get this computer's screen and keyboard.
        if version < 34 {
            host.forward_x11 = false;
        }
        PortKnock::retain_valid(&mut host.port_knock);
        host.terminal.retain_valid();
        host.tags = normalize_tags(&host.tags);
        host.post_login_commands =
            normalize_login_commands(std::mem::take(&mut host.post_login_commands));
        bookmarks::retain_valid(&mut host.bookmarks);
    }
    for group in &mut library.groups {
        // Nor could an older file hold a Group's proxy command.
        if version < 26 {
            group.defaults = GroupDefaults::default();
        }
        group.defaults.tags = normalize_tags(&group.defaults.tags);
    }
    Ok(library)
}
