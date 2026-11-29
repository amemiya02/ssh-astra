//! A Host's own Terminal options (version 31): where a new shell starts, its
//! `TERM`, the environment variables sent with it, what the Delete key sends
//! and how the Alt key behaves; version 32 adds idle keepalive. Absent values
//! keep the app's behaviour from before they existed.

use serde::{Deserialize, Serialize};

use super::HostStoreError;
use crate::terminal::TerminalDelete;

/// The most environment variables one Host sends.
pub const MAX_ENVIRONMENT_VARIABLES: usize = 32;
const MAX_NAME_LENGTH: usize = 128;
const MAX_VALUE_LENGTH: usize = 4096;
const MAX_TERMINAL_TYPE_LENGTH: usize = 64;
/// A start directory longer than this would not fit the typed line.
const MAX_DIRECTORY_LENGTH: usize = 1024;
/// The shortest and longest idle keepalive interval, in seconds.
pub const MIN_IDLE_KEEPALIVE_SECONDS: u32 = 10;
pub const MAX_IDLE_KEEPALIVE_SECONDS: u32 = 3600;

/// The Terminal options a Host sets for itself. Flattened into the Host,
/// so each is a Host field of its own in the file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTerminalOptions {
    /// Where a new Terminal's shell starts; absent is the login directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_directory: Option<TerminalDirectory>,
    /// The `TERM` the shell is started with; absent is `xterm-256color`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_type: Option<String>,
    /// Sent as SSH environment requests before the shell starts, in order.
    /// The server may refuse any of them (OpenSSH's `AcceptEnv`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub environment: Vec<EnvironmentVariable>,
    /// What the Delete key sends; absent is the VT220 sequence `ESC [ 3 ~`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_delete: Option<TerminalDelete>,
    /// How the Alt (Option) key types; absent follows the `optionAsMeta`
    /// Terminal setting. Read by the UI only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt_key: Option<AltKey>,
    /// Idle keepalive (`terminal::IdleKeepalive`): an invisible empty line
    /// typed at an idle empty prompt after this many quiet seconds, so the
    /// shell's own idle timeout does not end it; absent is off. Needs
    /// Shell integration. Added in version 32.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_keepalive_seconds: Option<u32>,
}

/// Where a Terminal's shell starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TerminalDirectory {
    /// The File panel's default directory (`Host::default_directory`), or
    /// the login directory when it has none.
    FilePanel,
    /// A remote path: absolute, `~` or `~/…`.
    Path { path: String },
}

/// One environment variable sent before the shell starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvironmentVariable {
    pub name: String,
    pub value: String,
}

/// How the Alt key (Option on macOS) types in this Host's Terminals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AltKey {
    /// Sends Escape before the key, as Meta.
    Meta,
    /// Types the key's alternate characters.
    Characters,
}

impl HostTerminalOptions {
    /// The options as typed into the Host form, trimmed; refuses a value
    /// the shell could not use, naming its field.
    pub(crate) fn normalize(self) -> Result<Self, HostStoreError> {
        let terminal_directory = match self.terminal_directory {
            Some(TerminalDirectory::Path { path }) => {
                let path = path.trim();
                if path.is_empty() {
                    None
                } else if valid_directory(path) {
                    Some(TerminalDirectory::Path { path: path.into() })
                } else {
                    return Err(HostStoreError::Invalid("terminalDirectory"));
                }
            }
            other => other,
        };
        let terminal_type = match self.terminal_type.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(term) if valid_terminal_type(term) => Some(term.to_owned()),
            Some(_) => return Err(HostStoreError::Invalid("terminalType")),
        };
        let mut environment: Vec<EnvironmentVariable> = Vec::new();
        for variable in self.environment {
            let name = variable.name.trim();
            if name.is_empty() && variable.value.is_empty() {
                continue;
            }
            if !valid_name(name)
                || !valid_value(&variable.value)
                || environment.iter().any(|v| v.name == name)
            {
                return Err(HostStoreError::Invalid("environment"));
            }
            environment.push(EnvironmentVariable {
                name: name.to_owned(),
                value: variable.value,
            });
        }
        if environment.len() > MAX_ENVIRONMENT_VARIABLES {
            return Err(HostStoreError::Invalid("environment"));
        }
        Ok(Self {
            terminal_directory,
            terminal_type,
            environment,
            terminal_delete: self.terminal_delete,
            alt_key: self.alt_key,
            idle_keepalive_seconds: match self.idle_keepalive_seconds {
                Some(seconds) if !valid_keepalive(seconds) => {
                    return Err(HostStoreError::Invalid("idleKeepaliveSeconds"))
                }
                seconds => seconds,
            },
        })
    }

    /// Drops what a damaged file holds that [`Self::normalize`] would refuse.
    pub(crate) fn retain_valid(&mut self) {
        if matches!(&self.terminal_directory, Some(TerminalDirectory::Path { path }) if !valid_directory(path))
        {
            self.terminal_directory = None;
        }
        if self
            .terminal_type
            .as_deref()
            .is_some_and(|term| !valid_terminal_type(term))
        {
            self.terminal_type = None;
        }
        let mut seen = std::collections::HashSet::new();
        self.environment.retain(|variable| {
            valid_name(&variable.name)
                && valid_value(&variable.value)
                && seen.insert(variable.name.clone())
        });
        self.environment.truncate(MAX_ENVIRONMENT_VARIABLES);
        if self
            .idle_keepalive_seconds
            .is_some_and(|seconds| !valid_keepalive(seconds))
        {
            self.idle_keepalive_seconds = None;
        }
    }

    /// The directory a new shell starts in, given the Host's File panel
    /// default directory; `None` is the login directory.
    pub fn start_directory(&self, default_directory: Option<&str>) -> Option<String> {
        match &self.terminal_directory {
            None => None,
            Some(TerminalDirectory::Path { path }) => Some(path.clone()),
            Some(TerminalDirectory::FilePanel) => default_directory
                .map(str::trim)
                .filter(|path| !path.is_empty() && valid_directory(path))
                .map(str::to_owned),
        }
    }
}

fn valid_keepalive(seconds: u32) -> bool {
    (MIN_IDLE_KEEPALIVE_SECONDS..=MAX_IDLE_KEEPALIVE_SECONDS).contains(&seconds)
}

fn valid_directory(path: &str) -> bool {
    (path.starts_with('/') || path == "~" || path.starts_with("~/"))
        && path.len() <= MAX_DIRECTORY_LENGTH
        && !path.chars().any(char::is_control)
}

fn valid_terminal_type(term: &str) -> bool {
    !term.is_empty()
        && term.len() <= MAX_TERMINAL_TYPE_LENGTH
        && term
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
}

fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    name.len() <= MAX_NAME_LENGTH
        && bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn valid_value(value: &str) -> bool {
    value.len() <= MAX_VALUE_LENGTH && !value.contains('\0')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn variable(name: &str, value: &str) -> EnvironmentVariable {
        EnvironmentVariable {
            name: name.into(),
            value: value.into(),
        }
    }

    #[test]
    fn blank_values_are_left_unset() {
        let options = HostTerminalOptions {
            terminal_directory: Some(TerminalDirectory::Path { path: "  ".into() }),
            terminal_type: Some(" ".into()),
            environment: vec![variable(" ", "")],
            ..HostTerminalOptions::default()
        };
        assert_eq!(options.normalize().unwrap(), HostTerminalOptions::default());
    }

    #[test]
    fn values_are_trimmed_and_kept() {
        let options = HostTerminalOptions {
            terminal_directory: Some(TerminalDirectory::Path {
                path: " ~/work ".into(),
            }),
            terminal_type: Some(" vt100 ".into()),
            environment: vec![variable(" LANG ", " C.UTF-8")],
            terminal_delete: Some(TerminalDelete::Del),
            alt_key: Some(AltKey::Meta),
            idle_keepalive_seconds: Some(240),
        }
        .normalize()
        .unwrap();
        assert_eq!(
            options.terminal_directory,
            Some(TerminalDirectory::Path {
                path: "~/work".into()
            })
        );
        assert_eq!(options.terminal_type.as_deref(), Some("vt100"));
        assert_eq!(options.idle_keepalive_seconds, Some(240));
        // A value's spaces may matter.
        assert_eq!(options.environment, [variable("LANG", " C.UTF-8")]);
    }

    #[test]
    fn values_a_shell_cannot_use_are_refused_by_field() {
        let refused = |options: HostTerminalOptions| match options.normalize() {
            Err(HostStoreError::Invalid(field)) => field,
            other => panic!("expected a refusal, got {other:?}"),
        };
        for path in ["work", "~user/x", "/a\nb"] {
            let options = HostTerminalOptions {
                terminal_directory: Some(TerminalDirectory::Path { path: path.into() }),
                ..HostTerminalOptions::default()
            };
            assert_eq!(refused(options), "terminalDirectory", "{path:?}");
        }
        for term in ["xterm 256", "a;b", &"x".repeat(65)] {
            let options = HostTerminalOptions {
                terminal_type: Some(term.into()),
                ..HostTerminalOptions::default()
            };
            assert_eq!(refused(options), "terminalType", "{term:?}");
        }
        for environment in [
            vec![variable("1A", "x")],
            vec![variable("A-B", "x")],
            vec![variable("", "x")],
            vec![variable("A", "x\0")],
            vec![variable("A", "1"), variable("A", "2")],
            (0..=MAX_ENVIRONMENT_VARIABLES)
                .map(|n| variable(&format!("V{n}"), ""))
                .collect(),
        ] {
            let options = HostTerminalOptions {
                environment,
                ..HostTerminalOptions::default()
            };
            assert_eq!(refused(options), "environment");
        }
        for seconds in [0, 9, 3601] {
            let options = HostTerminalOptions {
                idle_keepalive_seconds: Some(seconds),
                ..HostTerminalOptions::default()
            };
            assert_eq!(refused(options), "idleKeepaliveSeconds", "{seconds}");
        }
    }

    #[test]
    fn the_start_directory_may_follow_the_file_panel() {
        let follow = HostTerminalOptions {
            terminal_directory: Some(TerminalDirectory::FilePanel),
            ..HostTerminalOptions::default()
        };
        assert_eq!(
            follow.start_directory(Some("/srv")).as_deref(),
            Some("/srv")
        );
        assert_eq!(follow.start_directory(None), None);
        // A File panel directory a shell cannot change to is the login directory.
        assert_eq!(follow.start_directory(Some("srv")), None);
        let own = HostTerminalOptions {
            terminal_directory: Some(TerminalDirectory::Path { path: "~".into() }),
            ..HostTerminalOptions::default()
        };
        assert_eq!(own.start_directory(Some("/srv")).as_deref(), Some("~"));
        assert_eq!(
            HostTerminalOptions::default().start_directory(Some("/srv")),
            None
        );
    }

    #[test]
    fn the_file_names_each_option_as_a_field() {
        let options = HostTerminalOptions {
            terminal_directory: Some(TerminalDirectory::FilePanel),
            terminal_type: Some("vt220".into()),
            environment: vec![variable("LANG", "C")],
            terminal_delete: Some(TerminalDelete::Del),
            alt_key: Some(AltKey::Characters),
            idle_keepalive_seconds: Some(60),
        };
        assert_eq!(
            serde_json::to_value(&options).unwrap(),
            serde_json::json!({
                "terminalDirectory": { "type": "filePanel" },
                "terminalType": "vt220",
                "environment": [{ "name": "LANG", "value": "C" }],
                "terminalDelete": "del",
                "altKey": "characters",
                "idleKeepaliveSeconds": 60,
            })
        );
        assert_eq!(
            serde_json::to_value(HostTerminalOptions::default()).unwrap(),
            serde_json::json!({})
        );
    }

    #[test]
    fn a_damaged_file_keeps_only_usable_values() {
        let mut options = HostTerminalOptions {
            terminal_directory: Some(TerminalDirectory::Path { path: "rel".into() }),
            terminal_type: Some("bad term".into()),
            environment: vec![
                variable("OK", "1"),
                variable("no-good", "2"),
                variable("OK", "3"),
            ],
            idle_keepalive_seconds: Some(1),
            ..HostTerminalOptions::default()
        };
        options.retain_valid();
        assert_eq!(
            options,
            HostTerminalOptions {
                environment: vec![variable("OK", "1")],
                ..HostTerminalOptions::default()
            }
        );
    }
}
