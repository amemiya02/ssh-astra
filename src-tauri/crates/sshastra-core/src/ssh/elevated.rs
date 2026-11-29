//! Elevated file access (ADR 0005): the Host's own `sftp-server` run under
//! `sudo` on an exec channel, spoken to as ordinary SFTP. The `sudo`
//! password goes once to the channel's stdin and is never kept.

use std::sync::Arc;
use std::time::Duration;

use russh::ChannelMsg;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroize;

use super::exec::ExecChannel;
use super::handshake::{within, Deadline};
use super::{BoxFuture, Connection, ExecError, ExecLimits, Prompter, SudoPasswordPrompt};
use crate::files::{join, FsError, FsResult, RemoteFs, SftpFs, SftpMux, SudoersCheck};

/// Finds an executable `sftp-server` and asks `sudo -n` whether it runs it
/// without a password (`sftp-server` exits 0 at the end of its stdin). Run by
/// `/bin/sh` whatever the login shell; it holds no `'` or `!`.
const PROBE: &str = r#"for p in "$(sed -n "s/^[[:space:]]*[Ss]ubsystem[[:space:]][[:space:]]*sftp[[:space:]][[:space:]]*\(\/[^[:space:]]*\).*/\1/p" /etc/ssh/sshd_config 2>/dev/null | head -n 1)" /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/ssh/sftp-server /usr/libexec/sftp-server /usr/lib/sftp-server /usr/local/libexec/sftp-server; do
  case "$p" in /*) [ -x "$p" ] || continue ;; *) continue ;; esac
  s=$(command -v sudo) || { echo nosudo; exit 0; }
  if "$s" -n -- "$p" </dev/null >/dev/null 2>&1; then echo "ready $s $p"; else echo "password $s $p"; fi
  exit 0
done
echo noserver"#;

const PROBE_LIMITS: ExecLimits =
    ExecLimits::within(Duration::from_secs(10)).with_output_limit(4 * 1024);
/// What each launch may spend waiting on the server (the clock stops while
/// the password question is open).
const STAGE_BUDGET: Duration = Duration::from_secs(20);
/// `sudo`'s default `passwd_tries`.
const PASSWORD_TRIES: usize = 3;
/// The most of `sudo`'s output an error shows.
const REPORTED_OUTPUT: usize = 2 * 1024;
/// The most stderr kept while waiting for the server to start.
const KEPT_OUTPUT: usize = 64 * 1024;
/// SFTP `INIT`, protocol version 3.
const INIT: [u8; 9] = [0, 0, 0, 5, 1, 0, 0, 0, 3];
const VERSION: u8 = 2;
const PUMP_BUFFER: usize = 256 * 1024;
/// Where sudoers candidates wait for `visudo`, under the login user's home.
const SUDOERS_CANDIDATES: &str = ".sshastra-sudoers";
const VISUDO_LIMITS: ExecLimits =
    ExecLimits::within(Duration::from_secs(15)).with_output_limit(64 * 1024);

/// What the probe found.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Probe {
    /// `sudo` runs the server without a password.
    Ready {
        sudo: String,
        server: String,
    },
    /// `sudo` wants a password, or refuses this user (the same until asked).
    Password {
        sudo: String,
        server: String,
    },
    NoSudo,
    NoServer,
}

impl Probe {
    /// Reads the probe's one line; paths must need no quoting in any shell.
    pub(super) fn parse(stdout: &str) -> Option<Self> {
        let mut words = stdout.lines().next()?.split(' ');
        let probe = match (words.next()?, words.next(), words.next()) {
            ("nosudo", None, None) => Self::NoSudo,
            ("noserver", None, None) => Self::NoServer,
            ("ready", Some(sudo), Some(server)) if plain_path(sudo) && plain_path(server) => {
                Self::Ready {
                    sudo: sudo.into(),
                    server: server.into(),
                }
            }
            ("password", Some(sudo), Some(server)) if plain_path(sudo) && plain_path(server) => {
                Self::Password {
                    sudo: sudo.into(),
                    server: server.into(),
                }
            }
            _ => return None,
        };
        words.next().is_none().then_some(probe)
    }
}

/// `^/[A-Za-z0-9._+/-]+$`: safe unquoted in every login shell.
fn plain_path(path: &str) -> bool {
    path.len() > 1
        && path.starts_with('/')
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+/-".contains(&b))
}

/// A marker `sudo` prints before asking, new for every launch.
fn new_marker() -> String {
    let mut bytes = [0u8; 8];
    // A predictable marker only lets a Host that already runs our sudo
    // mislead its own prompt; still, use the system's randomness.
    let _ = getrandom::fill(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("SSHASTRA-SUDO-{hex}:")
}

/// Where the next marker starts in `stderr` at or after `from`, and the
/// account `%p` named after it (up to the next `:`), once that is complete.
pub(super) fn find_marker(stderr: &[u8], marker: &str, from: usize) -> Option<(usize, String)> {
    let marker = marker.as_bytes();
    let searched = stderr.get(from..)?;
    let at = searched.windows(marker.len()).position(|w| w == marker)?;
    let rest = &searched[at + marker.len()..];
    let end = rest.iter().position(|&b| b == b':')?;
    let account = String::from_utf8_lossy(&rest[..end]).into_owned();
    Some((from + at + marker.len() + end + 1, account))
}

/// `sudo`'s output for an error: markers and the prompts after them
/// removed, at most [`REPORTED_OUTPUT`] bytes.
pub(super) fn reported_output(stderr: &[u8], marker: &str) -> String {
    let text = String::from_utf8_lossy(stderr);
    let mut out = String::new();
    let mut rest: &str = &text;
    while let Some(at) = rest.find(marker) {
        out.push_str(&rest[..at]);
        let after = &rest[at + marker.len()..];
        rest = after.find(':').map_or("", |end| &after[end + 1..]);
    }
    out.push_str(rest);
    capped(out)
}

/// `text` trimmed, at most [`REPORTED_OUTPUT`] bytes.
fn capped(text: String) -> String {
    let mut out = text.trim().to_owned();
    if out.len() > REPORTED_OUTPUT {
        let mut end = REPORTED_OUTPUT;
        while !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
    }
    out
}

/// The server's `VERSION` packet once it is whole in `stdout`.
fn version_packet(stdout: &[u8]) -> Result<Option<usize>, FsError> {
    if stdout.len() < 5 {
        return Ok(None);
    }
    let length = u32::from_be_bytes(stdout[..4].try_into().expect("four bytes")) as usize;
    if stdout[4] != VERSION || length > 64 * 1024 {
        return Err(FsError::Protocol(
            "the elevated SFTP server did not answer with VERSION".into(),
        ));
    }
    Ok((stdout.len() >= 4 + length).then_some(4 + length))
}

enum Launched {
    Elevated(SftpMux),
    Incorrect,
}

impl Connection {
    /// An SFTP session as the user `sudo` runs `sftp-server` as (Elevated
    /// file access, ADR 0005), asking `prompter` for `sudo`'s password when
    /// it wants one. Never stored on the Connection or in the
    /// ConnectionManager: it belongs to its caller alone.
    pub async fn open_elevated_sftp(
        self: &Arc<Self>,
        prompter: &dyn Prompter,
    ) -> Result<SftpFs, FsError> {
        let host = self.endpoint.address.as_str();
        let probe = self.probe_elevation().await;
        log::info!(
            "elevated files step=probe result={}",
            match &probe {
                Ok(Probe::Ready { .. }) => "ready",
                Ok(Probe::Password { .. }) => "password",
                Ok(Probe::NoSudo) => "nosudo",
                Ok(Probe::NoServer) => "noserver",
                Err(error) => error.log_kind(),
            }
        );
        let (sudo, server, needs_password) = match probe? {
            Probe::Ready { sudo, server } => (sudo, server, false),
            Probe::Password { sudo, server } => (sudo, server, true),
            Probe::NoSudo => return Err(FsError::SudoUnavailable),
            Probe::NoServer => return Err(FsError::SftpServerNotFound),
        };
        let outcome = async {
            for attempt in 0..PASSWORD_TRIES {
                let launched = self
                    .launch_elevated(host, prompter, &sudo, &server, needs_password, attempt > 0)
                    .await?;
                match launched {
                    Launched::Elevated(mux) => {
                        return SftpFs::start_elevated(Arc::clone(self), mux).await
                    }
                    Launched::Incorrect => {}
                }
            }
            Err(FsError::SudoPasswordIncorrect)
        }
        .await;
        log::info!(
            "elevated files step=launch result={}",
            match &outcome {
                Ok(_) => "elevated",
                Err(FsError::SudoPasswordIncorrect) => "incorrect",
                Err(FsError::SudoRefused(_)) => "refused",
                Err(FsError::SudoTimedOut(_)) => "timedOut",
                Err(FsError::Cancelled) => "cancelled",
                Err(error) => error.log_kind(),
            }
        );
        outcome
    }

    /// The check a sudoers file passes before an elevated save replaces it
    /// (ADR 0005): `visudo -c -f` on a copy, run as the login user.
    pub fn sudoers_check(self: &Arc<Self>) -> Visudo {
        Visudo {
            connection: Arc::clone(self),
        }
    }

    fn exec_error(&self, error: ExecError) -> FsError {
        match error {
            ExecError::TimedOut => FsError::CommandTimedOut,
            ExecError::Ssh(error) => self.sftp_channel_error(error),
            _ if self.is_closed() => FsError::NotConnected,
            other => FsError::Protocol(other.to_string()),
        }
    }

    async fn probe_elevation(&self) -> Result<Probe, FsError> {
        let output = self
            .exec(&format!("exec /bin/sh -c '{PROBE}'"), PROBE_LIMITS)
            .await
            .map_err(|error| self.exec_error(error))?;
        Probe::parse(&String::from_utf8_lossy(&output.stdout)).ok_or_else(|| {
            FsError::Protocol("the Host answered the sudo probe unexpectedly".into())
        })
    }

    /// One launch of the server under `sudo`, answering one password
    /// question when it asks.
    async fn launch_elevated(
        &self,
        host: &str,
        prompter: &dyn Prompter,
        sudo: &str,
        server: &str,
        needs_password: bool,
        retry: bool,
    ) -> Result<Launched, FsError> {
        let marker = new_marker();
        // No PTY, environment or agent forwarding: a bare exec channel.
        let command = if needs_password {
            format!("exec {sudo} -S -k -p '{marker}%p:' -- {server}")
        } else {
            format!("exec {sudo} -n -- {server}")
        };
        let deadline = Deadline::new(STAGE_BUDGET);
        let mut channel = within(&deadline, self.open_exec(&command, STAGE_BUDGET))
            .await
            .ok_or_else(|| FsError::SudoTimedOut(String::new()))?
            .map_err(|error| match error {
                ExecError::Ssh(error) => self.sftp_channel_error(error),
                ExecError::TimedOut => FsError::SudoTimedOut(String::new()),
                other => FsError::Protocol(other.to_string()),
            })?;
        let result = self
            .start_server(
                &mut channel,
                Start {
                    host,
                    prompter,
                    marker: &marker,
                    needs_password,
                    retry,
                    deadline: &deadline,
                },
            )
            .await;
        match result {
            Ok(Some(leftover)) => Ok(Launched::Elevated(pump(channel, leftover))),
            Ok(None) => {
                let _ = channel.close().await;
                Ok(Launched::Incorrect)
            }
            Err(error) => {
                let _ = channel.close().await;
                Err(error)
            }
        }
    }

    /// Waits for the server's `VERSION`, answering the password question.
    /// `Some` holds the `VERSION` packet and anything after it; `None`
    /// means `sudo` asked again: the password was wrong.
    async fn start_server(
        &self,
        channel: &mut ExecChannel,
        start: Start<'_>,
    ) -> Result<Option<(Vec<u8>, Vec<u8>)>, FsError> {
        let Start {
            host,
            prompter,
            marker,
            needs_password,
            retry,
            deadline,
        } = start;
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        // Where stderr is searched for the next marker; `None` once the
        // password was sent (then a marker means it was wrong).
        let mut answered_at: Option<usize> = None;
        if !needs_password {
            channel
                .data_bytes(INIT.to_vec())
                .await
                .map_err(|e| self.sftp_channel_error(e))?;
            answered_at = Some(0);
        }
        loop {
            let message = within(deadline, channel.wait())
                .await
                .ok_or_else(|| FsError::SudoTimedOut(reported_output(&stderr, marker)))?;
            match message {
                Some(ChannelMsg::Data { data }) => {
                    stdout.extend_from_slice(&data);
                    if let Some(end) = version_packet(&stdout)? {
                        let leftover = stdout.split_off(end);
                        return Ok(Some((stdout, leftover)));
                    }
                }
                Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                    let room = KEPT_OUTPUT.saturating_sub(stderr.len());
                    stderr.extend_from_slice(&data[..data.len().min(room)]);
                    match answered_at {
                        Some(from) => {
                            if needs_password && find_marker(&stderr, marker, from).is_some() {
                                return Ok(None);
                            }
                        }
                        None => {
                            let Some((after, asked_for)) = find_marker(&stderr, marker, 0) else {
                                continue;
                            };
                            let answer = {
                                let _pause = deadline.pause();
                                prompter
                                    .sudo_password(SudoPasswordPrompt {
                                        host: host.to_owned(),
                                        user: self.authenticated_user.clone(),
                                        asked_for,
                                        retry,
                                    })
                                    .await
                            };
                            let Some(secret) = answer else {
                                return Err(FsError::Cancelled);
                            };
                            // One write: sudo reads the password a byte at a
                            // time up to the newline, so INIT reaches the
                            // server unchanged. `Secret::save` is ignored.
                            let mut bytes = secret.value.into_bytes();
                            bytes.push(b'\n');
                            bytes.extend_from_slice(&INIT);
                            let sent = channel.data_bytes(bytes.clone()).await;
                            bytes.zeroize();
                            sent.map_err(|e| self.sftp_channel_error(e))?;
                            answered_at = Some(after);
                        }
                    }
                }
                Some(ChannelMsg::Eof | ChannelMsg::Close | ChannelMsg::ExitStatus { .. })
                | None => {
                    if self.is_closed() {
                        return Err(FsError::NotConnected);
                    }
                    return Err(FsError::SudoRefused(reported_output(&stderr, marker)));
                }
                Some(ChannelMsg::Failure) => {
                    return Err(FsError::SudoRefused(reported_output(&stderr, marker)));
                }
                Some(_) => {}
            }
        }
    }
}

/// Checks sudoers candidates with the Host's `visudo` as the login user:
/// the candidate goes to a private folder in the user's home over the user's
/// own SFTP session, `visudo -c -f` reads it, and it is deleted again.
pub struct Visudo {
    connection: Arc<Connection>,
}

impl SudoersCheck for Visudo {
    fn check<'a>(&'a self, contents: &'a [u8]) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            let user = self.connection.open_sftp().await?;
            let dir = user.private_home_directory(SUDOERS_CANDIDATES).await?;
            let candidate = join(&dir, &uuid::Uuid::new_v4().simple().to_string());
            if !plain_path(&candidate) {
                return Err(FsError::Protocol(format!(
                    "cannot run visudo on {candidate}: the path needs quoting"
                )));
            }
            let mut writer = user.create_new(&candidate, true).await?;
            let written = async {
                let io = |e: std::io::Error| FsError::Protocol(format!("{candidate}: {e}"));
                writer.write_all(contents).await.map_err(io)?;
                writer.shutdown().await.map_err(io)
            }
            .await;
            let checked = match written {
                Ok(()) => self.visudo(&candidate).await,
                Err(error) => Err(error),
            };
            let _ = user.remove_file(&candidate).await;
            log::info!(
                "elevated files step=visudo result={}",
                match &checked {
                    Ok(()) => "valid",
                    Err(error) => error.log_kind(),
                }
            );
            checked
        })
    }
}

impl Visudo {
    async fn visudo(&self, candidate: &str) -> FsResult<()> {
        // `/usr/sbin` is often not on an ordinary user's PATH.
        let script =
            format!("v=$(command -v visudo) || v=/usr/sbin/visudo; exec \"$v\" -c -f {candidate}");
        let output = self
            .connection
            .exec(&format!("exec /bin/sh -c '{script}'"), VISUDO_LIMITS)
            .await
            .map_err(|error| self.connection.exec_error(error))?;
        if output.status == 0 {
            return Ok(());
        }
        let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
        text.push_str(&String::from_utf8_lossy(&output.stderr));
        Err(FsError::SudoersInvalid(capped(text)))
    }
}

struct Start<'a> {
    host: &'a str,
    prompter: &'a dyn Prompter,
    marker: &'a str,
    needs_password: bool,
    retry: bool,
    deadline: &'a Arc<Deadline>,
}

/// Bridges the started server's channel to a [`SftpMux`]: stdout to the
/// mux, the mux to stdin; stderr is dropped. When the mux lets go, the
/// server gets end of file and the channel closes.
fn pump(mut channel: ExecChannel, (version, leftover): (Vec<u8>, Vec<u8>)) -> SftpMux {
    let (ours, theirs) = tokio::io::duplex(PUMP_BUFFER);
    tokio::spawn(async move {
        let (mut from_mux, mut to_mux) = tokio::io::split(theirs);
        let mut buffer = vec![0; 32 * 1024];
        if to_mux.write_all(&leftover).await.is_ok() {
            loop {
                tokio::select! {
                    message = channel.wait() => match message {
                        Some(ChannelMsg::Data { data }) => {
                            if to_mux.write_all(&data).await.is_err() {
                                break;
                            }
                        }
                        Some(ChannelMsg::Eof | ChannelMsg::Close) | None => break,
                        Some(_) => {}
                    },
                    read = from_mux.read(&mut buffer) => match read {
                        Ok(0) | Err(_) => {
                            let _ = channel.eof().await;
                            break;
                        }
                        Ok(n) => {
                            if channel.data_bytes(buffer[..n].to_vec()).await.is_err() {
                                break;
                            }
                        }
                    },
                }
            }
        }
        let _ = to_mux.shutdown().await;
        let _ = channel.close().await;
    });
    SftpMux::new(ours, version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_each_probe_answer() {
        assert_eq!(
            Probe::parse("ready /usr/bin/sudo /usr/lib/openssh/sftp-server\n"),
            Some(Probe::Ready {
                sudo: "/usr/bin/sudo".into(),
                server: "/usr/lib/openssh/sftp-server".into()
            })
        );
        assert_eq!(
            Probe::parse("password /usr/bin/sudo /usr/libexec/openssh/sftp-server\n"),
            Some(Probe::Password {
                sudo: "/usr/bin/sudo".into(),
                server: "/usr/libexec/openssh/sftp-server".into()
            })
        );
        assert_eq!(Probe::parse("nosudo\n"), Some(Probe::NoSudo));
        assert_eq!(Probe::parse("noserver\n"), Some(Probe::NoServer));
    }

    #[test]
    fn refuses_paths_that_would_need_quoting() {
        for line in [
            "ready /usr/bin/sudo /tmp/a b",
            "ready /usr/bin/sudo /tmp/$(id)",
            "ready sudo /usr/lib/openssh/sftp-server",
            "ready /usr/bin/sudo /tmp/a;reboot",
            "ready /usr/bin/sudo",
            "password /usr/bin/sudo /tmp/'x'",
            "",
            "hello",
        ] {
            assert_eq!(Probe::parse(line), None, "{line:?}");
        }
    }

    #[test]
    fn finds_the_marker_past_a_lecture_and_reads_the_account() {
        let marker = "SSHASTRA-SUDO-0011223344556677:";
        let stderr = format!("We trust you have received the usual lecture.\n{marker}root:");
        let (after, account) = find_marker(stderr.as_bytes(), marker, 0).unwrap();
        assert_eq!(account, "root");
        assert_eq!(after, stderr.len());
        assert_eq!(find_marker(stderr.as_bytes(), marker, after), None);

        // sudo-rs wraps the prompt; the account is still what %p gave.
        let wrapped = format!("[sudo: {marker}alice:] Password:");
        assert_eq!(
            find_marker(wrapped.as_bytes(), marker, 0).map(|(_, a)| a),
            Some("alice".into())
        );
        // Not complete until the colon after %p arrives.
        assert_eq!(
            find_marker(format!("{marker}ali").as_bytes(), marker, 0),
            None
        );
    }

    #[test]
    fn reported_output_drops_markers_and_is_capped() {
        let marker = "SSHASTRA-SUDO-0011223344556677:";
        let stderr =
            format!("{marker}alice:\nSorry, try again.\n{marker}alice:\nalice is not allowed\n");
        assert_eq!(
            reported_output(stderr.as_bytes(), marker),
            "Sorry, try again.\n\nalice is not allowed"
        );
        let long = "é".repeat(3000);
        let reported = reported_output(long.as_bytes(), marker);
        assert!(reported.len() <= REPORTED_OUTPUT);
        assert!(reported.chars().all(|c| c == 'é'));
    }

    #[test]
    fn markers_are_new_each_launch_and_need_no_quoting() {
        let (a, b) = (new_marker(), new_marker());
        assert_ne!(a, b);
        assert!(a.starts_with("SSHASTRA-SUDO-") && a.len() == "SSHASTRA-SUDO-".len() + 17);
        assert!(!a.contains(['\'', '!', '%']));
    }
}
