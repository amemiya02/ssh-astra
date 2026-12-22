//! Parsed Host settings and the problems reported by import sources.

use std::borrow::Cow;
use std::net::Ipv6Addr;
use std::path::{Component, Path, PathBuf};

use encoding_rs::{Encoding, GBK, WINDOWS_1252};
use serde::{Deserialize, Serialize};

use crate::forward::ForwardDraft;

mod csv;
pub use csv::parse_csv;

mod electerm;
pub use electerm::parse_electerm;

mod finalshell;
pub use finalshell::parse_finalshell;

mod mobaxterm;
pub use mobaxterm::parse_mobaxterm;

mod putty;
pub use putty::parse_putty;

mod recognize;
pub use recognize::{recognize_file, recognize_folder, ImportFormat, SourceLayout};

mod securecrt;
pub use securecrt::{parse_securecrt, SECURECRT_NON_SESSION_FILES};

mod session_folder;

mod source;
pub use source::{recognize_path, RecognizedSource};

mod windterm;
pub use windterm::parse_windterm;

mod xshell;
pub use xshell::parse_xshell;

/// A Host as the source describes it, ready to save. `jump_host` names
/// another `ConfigHost` (or an already saved Host) by name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigHost {
    pub name: String,
    pub address: String,
    pub port: u16,
    pub user: String,
    /// `~/` is kept as written; `HostAuth::Key` understands it.
    pub identity_file: Option<PathBuf>,
    pub identities_only: bool,
    pub forward_agent: bool,
    /// Trusted X11 forwarding. Hosts files keep this struct for linked
    /// Hosts, and those before version 34 have no such field.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forward_x11: bool,
    pub keepalive_seconds: Option<u32>,
    pub jump_host: Option<String>,
    pub proxy_command: Option<String>,
    pub forwards: Vec<ForwardDraft>,
    /// Group names from the top level to the Host's immediate Group.
    pub group_path: Vec<String>,
}

impl ConfigHost {
    /// A Host with the four required SSH fields and empty/default optional fields.
    pub(crate) fn basic(
        name: impl Into<String>,
        address: impl Into<String>,
        port: u16,
        user: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            address: address.into(),
            port,
            user: user.into(),
            identity_file: None,
            identities_only: false,
            forward_agent: false,
            forward_x11: false,
            keepalive_seconds: None,
            jump_host: None,
            proxy_command: None,
            forwards: Vec::new(),
            group_path: Vec::new(),
        }
    }
}

/// Something in the config that could not be imported as written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportIssue {
    /// A Host alias, directive, or relative source location.
    pub entry: String,
    /// One-based physical line for issues reported by location.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    /// The Host was not imported at all (otherwise only this part of it).
    pub dropped: bool,
    pub problem: ImportProblem,
}

impl ImportIssue {
    pub(crate) fn entry(entry: impl Into<String>, dropped: bool, problem: ImportProblem) -> Self {
        Self {
            entry: entry.into(),
            line: None,
            dropped,
            problem,
        }
    }

    pub(crate) fn at_line(line: usize, dropped: bool, problem: ImportProblem) -> Self {
        Self {
            entry: String::new(),
            line: Some(line),
            dropped,
            problem,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ImportProblem {
    /// A directive's value could not be understood.
    InvalidValue {
        directive: String,
        value: String,
    },
    /// A directive sshastra cannot do (yet).
    Unsupported {
        directive: String,
    },
    /// `ForwardX11` without `ForwardX11Trusted`. SSH Astra forwards X11 only
    /// as trusted, so the Host has it off.
    UntrustedX11Forwarding,
    /// An `Include` could not be read.
    IncludeFailed {
        reason: String,
    },
    /// A `ProxyJump` chain goes through Host `hop`, which the config itself
    /// reaches another way; a Host has one Jump host chain.
    JumpChainConflict {
        hop: String,
    },
    /// The Jump hosts lead back to this Host.
    JumpHostLoop,
    /// The Jump host `hop` is not imported, so neither is this Host.
    JumpHostUnavailable {
        hop: String,
    },
    CsvHeaders,
    CsvMissingField {
        field: &'static str,
    },
    CsvInvalidPort,
    CsvInvalidGroup,
    CsvMalformedRecord,
    PuttyFile,
    PuttySessionName,
    PuttyCredentials,
    PuttyUnsupportedProtocol,
    PuttyDefaultUser,
    PuttyInvalidOption {
        option: &'static str,
    },
    PuttyUnsupportedOptions {
        options: String,
    },
    MobaxtermFile,
    MobaxtermSession,
    MobaxtermUnsupportedSession,
    MobaxtermInvalidPort,
    MobaxtermInvalidGroup,
    MobaxtermInvalidGateway,
    MobaxtermDefaultUser,
    MobaxtermKeyPath,
    MobaxtermUnsupportedSettings,
    XshellCredentials,
    XshellFile,
    XshellFolderLimit,
    XshellInvalidPort,
    XshellUnsupportedSession,
    XshellDefaultUser,
    XshellKeyPath,
    XshellUnsupportedSettings,
    XshellUnsupportedProxy,
    XshellInvalidJumpHost,
    SecurecrtCredentials,
    SecurecrtFile,
    SecurecrtFolderLimit,
    SecurecrtInvalidPort,
    SecurecrtUnsupportedSession,
    SecurecrtDefaultUser,
    SecurecrtKeyPath,
    SecurecrtUnsupportedSettings,
    SecurecrtUnsupportedFirewall,
    SecurecrtJumpHostUnavailable,
    WindtermFile,
    WindtermSession,
    WindtermUnsupportedSession,
    WindtermInvalidPort,
    WindtermInvalidGroup,
    WindtermCredentials,
    WindtermDefaultUser,
    WindtermKeyPath,
    /// WindTerm settings left out, by name, comma separated.
    WindtermUnsupportedSettings {
        settings: String,
    },
    FinalshellFile,
    FinalshellFolderLimit,
    FinalshellSession,
    FinalshellUnsupportedSession,
    FinalshellInvalidPort,
    FinalshellInvalidGroup,
    FinalshellCredentials,
    FinalshellDefaultUser,
    FinalshellKeyPath,
    /// FinalShell settings left out, by name, comma separated.
    FinalshellUnsupportedSettings {
        settings: String,
    },
    ElectermFile,
    ElectermSession,
    ElectermUnsupportedSession,
    ElectermInvalidPort,
    ElectermInvalidGroup,
    ElectermDefaultUser,
    ElectermCredentials,
    ElectermKeyPath,
    /// An SSH tunnel with no Port forward kind here (a SOCKS proxy on the
    /// server) or an invalid address or port.
    ElectermUnsupportedTunnel,
    /// electerm bookmark settings left out, by name, comma separated.
    ElectermUnsupportedSettings {
        settings: String,
    },
}

/// The outcome of parsing an import source.
///
/// A parser adds a Host with [`ParsedConfig::push_host`] or links an issue
/// with [`ParsedConfig::link`], so that the import preview shows a Host's
/// partial issues (`dropped: false`) on that Host. Issues it links to no Host
/// (entries left out, unreadable files, directives) show on their own.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedConfig {
    pub hosts: Vec<ConfigHost>,
    pub issues: Vec<ImportIssue>,
    /// `(host, issue)`: `issues[issue]` concerns `hosts[host]`.
    pub host_issues: Vec<(usize, usize)>,
}

impl ParsedConfig {
    /// Adds `host` and the problems with the parts of it left out.
    pub fn push_host(&mut self, host: ConfigHost, problems: impl IntoIterator<Item = ImportIssue>) {
        let index = self.hosts.len();
        self.hosts.push(host);
        for issue in problems {
            self.link(index, self.issues.len());
            self.issues.push(issue);
        }
    }

    /// Adds `host` and links each partial `ImportProblem` under `host.name`.
    pub(crate) fn push_host_problems(
        &mut self,
        host: ConfigHost,
        problems: impl IntoIterator<Item = ImportProblem>,
    ) {
        let entry = host.name.clone();
        self.push_host(
            host,
            problems
                .into_iter()
                .map(|problem| ImportIssue::entry(&entry, false, problem)),
        );
    }

    /// Records that `issues[issue]` concerns `hosts[host]`.
    pub fn link(&mut self, host: usize, issue: usize) {
        self.host_issues.push((host, issue));
    }

    /// Links every partial issue not linked yet whose `entry` is a Host's
    /// name, for sources whose issues name the Host (the first of that name).
    pub fn link_issues_by_name(&mut self) {
        let linked: std::collections::HashSet<usize> =
            self.host_issues.iter().map(|&(_, issue)| issue).collect();
        let mut by_name = std::collections::HashMap::new();
        for (index, host) in self.hosts.iter().enumerate() {
            by_name.entry(host.name.as_str()).or_insert(index);
        }
        let links: Vec<_> = self
            .issues
            .iter()
            .enumerate()
            .filter(|(index, issue)| !issue.dropped && !linked.contains(index))
            .filter_map(|(index, issue)| Some((*by_name.get(issue.entry.as_str())?, index)))
            .collect();
        self.host_issues.extend(links);
    }

    /// The Host each issue concerns, by issue index.
    pub fn issue_hosts(&self) -> Vec<Option<usize>> {
        let mut hosts = vec![None; self.issues.len()];
        for &(host, issue) in &self.host_issues {
            if let Some(slot) = hosts.get_mut(issue) {
                *slot = Some(host);
            }
        }
        hosts
    }
}

/// Reads the text of an import source: by its byte order mark (whose text
/// must then be valid), else as UTF-8, GBK or Windows-1252, the first that
/// fits. `None` only for text that its byte order mark says it is not.
pub fn decode_text(bytes: &[u8]) -> Option<Cow<'_, str>> {
    if let Some((encoding, bom_length)) = Encoding::for_bom(bytes) {
        return encoding.decode_without_bom_handling_and_without_replacement(&bytes[bom_length..]);
    }
    Some(decode_ansi(bytes))
}

/// Text written in a Windows code page without saying which one: UTF-8 if
/// it is valid, else GBK, else Windows-1252.
fn decode_ansi(bytes: &[u8]) -> Cow<'_, str> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.into();
    }
    GBK.decode_without_bom_handling_and_without_replacement(bytes)
        .unwrap_or_else(|| WINDOWS_1252.decode_without_bom_handling(bytes).0)
}

/// Non-empty trimmed string value from a JSON object.
fn json_text<'a>(
    settings: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Option<&'a str> {
    settings
        .get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Port number (1..=65535) from a JSON number or string; missing/`null` defaults to 22.
/// When `allow_empty_string` is true, blank strings also default to 22.
fn json_port(
    value: Option<&serde_json::Value>,
    allow_empty_string: bool,
    invalid: ImportProblem,
) -> Result<u16, ImportProblem> {
    let port = match value {
        None | Some(serde_json::Value::Null) => return Ok(22),
        Some(serde_json::Value::String(text)) if allow_empty_string && text.trim().is_empty() => {
            return Ok(22)
        }
        Some(serde_json::Value::Number(number)) => number.as_u64(),
        Some(serde_json::Value::String(text)) => text.trim().parse().ok(),
        Some(_) => None,
    };
    port.and_then(|port| u16::try_from(port).ok())
        .filter(|&port| port != 0)
        .ok_or(invalid)
}

fn valid_label(value: &str) -> bool {
    !value.is_empty() && !value.chars().any(char::is_control)
}

fn ssh_address(value: &str) -> Option<&str> {
    let host = value
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(value);
    if host.contains(':') {
        return host.parse::<Ipv6Addr>().is_ok().then_some(host);
    }
    let valid = value == host
        && !host.is_empty()
        && host
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '.' | '-' | '_'));
    valid.then_some(host)
}

fn relative_session_path<'a>(path: &'a Path, extension: &str) -> Option<Vec<&'a str>> {
    if !path.extension()?.to_str()?.eq_ignore_ascii_case(extension) {
        return None;
    }
    path.components()
        .map(|component| {
            let Component::Normal(part) = component else {
                return None;
            };
            let part = part.to_str()?;
            (valid_label(part) && !part.trim().is_empty() && !part.contains(['\\', ':']))
                .then_some(part)
        })
        .collect()
}

fn portable_key_path(value: &str) -> Option<PathBuf> {
    let value = value
        .strip_prefix('"')
        .and_then(|path| path.strip_suffix('"'))
        .unwrap_or(value);
    let windows_absolute =
        matches!(value.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic());
    if !valid_label(value) || value.contains("://") {
        return None;
    }
    (Path::new(value).is_absolute()
        || windows_absolute
        || value.starts_with("~/")
        || value.starts_with("\\\\"))
    .then(|| PathBuf::from(value))
}
