//! Key sign-in setup: adds a public key to the `authorized_keys` of a Host's
//! login user, then checks on a private Connection that the server accepts
//! that key by itself. Nothing already on the Host is removed, rewritten or
//! given another mode.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use russh::keys::ssh_key::public::KeyData;
use russh::keys::{PublicKey, PublicKeyBase64};
use serde::Serialize;

use super::{
    disconnect_route, shell_quote, ConnectError, Connection, ConnectionManager, ConnectionPurpose,
    ExecError, ExecLimits, ExecOutput, Prompter, CONNECT_TIMEOUT,
};
use crate::hosts::{Host, HostAuth};

/// Slow login shells included.
const LIMITS: ExecLimits = ExecLimits::within(Duration::from_secs(30));

/// The most of the Host's output an error shows.
const REPORTED_OUTPUT: usize = 2 * 1024;

/// Adds the `authorized_keys` line `$1` unless its key is there already. Runs
/// as one quoted word in any login shell, so it has no `'`, `!`, backslash
/// or line break (csh and fish read those differently). Each marker is a line
/// of its own, which neither a login message nor a device that repeats the
/// command prints; without the first, no POSIX shell ran this.
///
/// `LC_ALL=C` lets `grep` read lines that are not UTF-8. A key counts as
/// present unless its line is a comment, and as limited when the first such
/// line puts options before it, since a fixed command there wins over a plain
/// line below. A last line without its line break gets one first, also when
/// `tail` cannot tell. The key is looked for again after writing, since a full
/// disk may cut it short.
const INSTALL: &str = concat!(
    "echo; echo sshastra-key:start; ",
    "LC_ALL=C; export LC_ALL; umask 077; ",
    "cd \"${HOME:?}\" || exit 1; ",
    "f=.ssh/authorized_keys; ",
    "if [ -f /etc/openwrt_release ] && [ -d /etc/dropbear ] && [ \"$(id -u)\" = 0 ]; ",
    "then f=/etc/dropbear/authorized_keys; fi; ",
    "d=${f%/*}; a=${1%% *}; k=${1#* }; k=${k%% *}; ",
    "has() { grep \"^[[:space:]]*[^#[:space:]].*$k\" \"$f\"; }; ",
    "[ -d \"$d\" ] || mkdir \"$d\" || exit 1; ",
    "if [ -f \"$f\" ] && has >/dev/null; then ",
    "if has | head -n 1 | grep \"^[[:space:]]*$a[[:space:]][[:space:]]*$k\" >/dev/null; ",
    "then echo sshastra-key:present; else echo sshastra-key:limited; fi; exit 0; fi; ",
    "end=; if [ -s \"$f\" ]; then end=$(tail -c 1 \"$f\") || end=x; fi; ",
    "{ if [ -n \"$end\" ]; then echo; fi; echo \"$1\"; } >> \"$f\" || exit 1; ",
    "has >/dev/null || exit 1; ",
    "if command -v restorecon >/dev/null 2>&1; ",
    "then restorecon -F \"$d\" \"$f\" >/dev/null 2>&1; fi; ",
    "echo sshastra-key:added",
);
const STARTED: &str = "sshastra-key:start";
const ADDED: &str = "sshastra-key:added";
const PRESENT: &str = "sshastra-key:present";
const LIMITED: &str = "sshastra-key:limited";

/// What a key's comment keeps besides letters and digits.
const COMMENT_MARKS: &str = " @._+:,=/-";

/// What [`ConnectionManager::install_public_key`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyInstall {
    Added,
    AlreadyPresent,
}

/// The server's answer to a key offered alone ([`ConnectionManager::check_key`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeySignIn {
    Accepted,
    /// Accepted, and the server wants another method too (e.g. a code).
    AcceptedWithMore,
    Refused,
}

#[derive(Debug, thiserror::Error)]
pub enum KeySetupError {
    #[error("this is not a public key that can be installed")]
    InvalidKey,
    /// Windows OpenSSH servers, network devices, restricted accounts.
    #[error("the Host has no POSIX shell to add the key with")]
    Unsupported,
    /// The open Connection of this Host, the target or one of its Jump
    /// hosts, predates an edit of it.
    #[error("{host} is still connected with its earlier address, user, Jump host or proxy")]
    OtherTarget { host: String },
    /// A fixed command, a certificate authority, an expiry time and the like:
    /// signing in may work and still give no shell.
    #[error("the Host already lists this key with options of its own")]
    Limited,
    #[error("the key could not be added on the Host{separator}{output}", separator = if .output.is_empty() { "" } else { ": " })]
    Failed { output: String },
    #[error(transparent)]
    Exec(#[from] ExecError),
}

/// `public_key` as sent: the key alone, without options, and a comment of
/// letters, digits and [`COMMENT_MARKS`] only. Whoever made the key chose its
/// comment, and shells differ in what ends a quoted word: PowerShell, a
/// Windows server's login shell, takes typographic quotes for plain ones.
fn authorized_keys_line(public_key: &str) -> Option<String> {
    let public_key = public_key.trim();
    if public_key.contains(char::is_control) {
        return None;
    }
    let key = PublicKey::from_openssh(public_key).ok()?;
    if matches!(key.key_data(), KeyData::Certificate(_)) {
        return None;
    }
    let comment: String = key
        .comment()
        .as_str_lossy()
        .chars()
        .map(|c| match c {
            _ if c.is_alphanumeric() || COMMENT_MARKS.contains(c) => c,
            _ => '_',
        })
        .collect();
    let line = format!(
        "{} {} {comment}",
        key.algorithm().as_str(),
        key.public_key_base64()
    );
    Some(line.trim_end().to_owned())
}

fn installed(output: &ExecOutput) -> Result<KeyInstall, KeySetupError> {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut lines = stdout.lines().map(str::trim);
    if !lines.any(|line| line == STARTED) {
        return Err(KeySetupError::Unsupported);
    }
    for line in lines {
        match line {
            ADDED => return Ok(KeyInstall::Added),
            PRESENT => return Ok(KeyInstall::AlreadyPresent),
            LIMITED => return Err(KeySetupError::Limited),
            _ => {}
        }
    }
    let mut output: String = String::from_utf8_lossy(&output.stderr)
        .trim()
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    output.truncate(output.floor_char_boundary(REPORTED_OUTPUT));
    Err(KeySetupError::Failed { output })
}

impl ConnectionManager {
    /// Adds `public_key` (one `authorized_keys` line) for the login user of
    /// `host`, unless the key is there already. `connection` must lead to that
    /// very account, through `jump_hosts`; one opened before a Host on the way
    /// was edited may not, and then nothing is sent.
    pub async fn install_public_key(
        &self,
        connection: &Connection,
        jump_hosts: &[Host],
        host: &Host,
        public_key: &str,
    ) -> Result<KeyInstall, KeySetupError> {
        if let Some(outdated) = self.outdated_hop(connection, jump_hosts, host) {
            return Err(KeySetupError::OtherTarget {
                host: outdated.name.clone(),
            });
        }
        let line = authorized_keys_line(public_key).ok_or(KeySetupError::InvalidKey)?;
        let command = format!(
            "exec /bin/sh -c {} sshastra {}",
            shell_quote(INSTALL),
            shell_quote(&line)
        );
        match connection.exec(&command, LIMITS).await {
            Ok(output) => installed(&output),
            // The server runs no commands.
            Err(ExecError::Ssh(russh::Error::RequestDenied)) => Err(KeySetupError::Unsupported),
            // Some devices answer a command without an exit status; so does a
            // Connection that drops.
            Err(ExecError::MissingExitStatus) if !connection.is_closed() => {
                Err(KeySetupError::Unsupported)
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Whether the server accepts `identity_file` by itself for `host`: signs
    /// in on a private Connection with that key only (its copy in ssh-agent
    /// or the file, whose passphrase `prompter` is asked for) and closes it.
    /// Jump hosts are reached as usual, over their shared Connections. Tries
    /// and changes no saved credential of the Host. An error says nothing
    /// about the key: the check could not finish.
    pub async fn check_key(
        &self,
        jump_hosts: &[Host],
        host: &Host,
        identity_file: PathBuf,
        prompter: Arc<dyn Prompter>,
    ) -> Result<KeySignIn, ConnectError> {
        let host = Host {
            auth: HostAuth::Key { identity_file },
            identities_only: true,
            ..host.clone()
        };
        let more_wanted = AtomicBool::new(false);
        let purpose = ConnectionPurpose::KeyCheck(&more_wanted);
        match self
            .connect_route(jump_hosts, &host, prompter, purpose)
            .await
        {
            Ok(connection) => {
                let _ = tokio::time::timeout(CONNECT_TIMEOUT, disconnect_route(connection)).await;
                Ok(KeySignIn::Accepted)
            }
            Err(_) if more_wanted.load(Ordering::Relaxed) => Ok(KeySignIn::AcceptedWithMore),
            Err(
                ConnectError::KeyRejected { .. }
                | ConnectError::AgentKeysRejected
                | ConnectError::NoSupportedMethod { .. },
            ) => Ok(KeySignIn::Refused),
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIcBDB1UjHN/eesqq7DdD1lWjjN3fCPWh4CoYJ5wJZ3R";

    fn output(stdout: &str, stderr: &str, status: u32) -> ExecOutput {
        ExecOutput {
            stdout: stdout.into(),
            stderr: stderr.into(),
            status,
        }
    }

    #[test]
    fn the_script_reads_the_same_inside_quotes_in_every_login_shell() {
        assert!(!INSTALL.contains(['\'', '!', '\\', '\n']));
    }

    #[test]
    fn only_a_single_plain_public_key_is_sent() {
        assert_eq!(authorized_keys_line(KEY).as_deref(), Some(KEY));
        assert_eq!(
            authorized_keys_line(&format!("{KEY} a \\'; rm -rf ~ !x\n")),
            Some(format!("{KEY} a ___ rm -rf _ _x"))
        );
        // PowerShell ends a quoted word at any of these.
        assert_eq!(
            authorized_keys_line(&format!(
                "{KEY} me\u{2018}\u{2019}\u{201a}\u{201b}@桌面-1.lan"
            )),
            Some(format!("{KEY} me____@桌面-1.lan"))
        );
        for refused in [
            "",
            "ssh-ed25519",
            "ssh-ed25519 AAAA",
            &format!("{KEY}\n{KEY}"),
            &format!("{KEY} a\rb"),
            &format!("command=\"sh\" {KEY}"),
        ] {
            assert_eq!(authorized_keys_line(refused), None, "{refused:?}");
        }
    }

    #[test]
    fn a_login_message_does_not_hide_the_result() {
        let noisy = output(
            "Welcome!\r\nPS1 \r\nsshastra-key:start\r\nsshastra-key:added\r\n",
            "",
            0,
        );
        assert_eq!(installed(&noisy).unwrap(), KeyInstall::Added);
    }

    #[test]
    fn a_host_that_ran_no_posix_shell_is_unsupported() {
        // cmd.exe, and a device that repeats the command.
        for (stdout, stderr) in [
            ("", "'exec' is not recognized as an internal command\r\n"),
            (INSTALL, "% Invalid input\n"),
        ] {
            assert!(matches!(
                installed(&output(stdout, stderr, 1)),
                Err(KeySetupError::Unsupported)
            ));
        }
    }

    #[test]
    fn a_failed_script_reports_a_bounded_part_of_its_errors() {
        let stderr = format!("\u{1b}[2J{}", "é".repeat(3000));
        let error = installed(&output("sshastra-key:start\n", &stderr, 1)).unwrap_err();
        let KeySetupError::Failed { output } = error else {
            panic!("{error}");
        };
        assert!(output.len() <= REPORTED_OUTPUT);
        assert!(output
            .strip_prefix("[2J")
            .unwrap()
            .chars()
            .all(|c| c == 'é'));
    }
}
