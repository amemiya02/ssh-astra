//! The one way the core runs a command on a Host: every exec has a deadline.

use std::time::Duration;

use russh::{Channel, ChannelMsg, Sig};
use tokio::io::{AsyncWrite, AsyncWriteExt, DuplexStream};
use tokio::sync::oneshot;
use tokio::time::{timeout, timeout_at, Instant};

use super::Connection;

/// How long ending a command may take once it failed or ran out of time.
const END_TIMEOUT: Duration = Duration::from_millis(250);

/// The separate byte streams and exit status from an SSH exec channel.
#[derive(Debug, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: u32,
}

/// The bounds every command run through [`Connection::exec`] has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExecLimits {
    /// From asking for the channel to the command's exit status.
    pub timeout: Duration,
    /// The most stdout and stderr together may hold.
    pub output_limit: usize,
}

impl ExecLimits {
    /// The output limit unless a caller sets its own: 1 MiB.
    pub const DEFAULT_OUTPUT_LIMIT: usize = 1024 * 1024;

    pub const fn within(timeout: Duration) -> Self {
        Self {
            timeout,
            output_limit: Self::DEFAULT_OUTPUT_LIMIT,
        }
    }

    pub const fn with_output_limit(self, output_limit: usize) -> Self {
        Self {
            output_limit,
            ..self
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ExecError {
    #[error(transparent)]
    Ssh(#[from] russh::Error),
    #[error("the command was ended by signal {0:?}")]
    Signalled(russh::Sig),
    #[error("the SSH channel closed without reporting the command's exit status")]
    MissingExitStatus,
    #[error("the command exceeded the output limit")]
    OutputLimit,
    /// The deadline passed. The command was signalled and its channel closed.
    #[error("the command did not finish in time")]
    TimedOut,
    /// [`Connection::exec_until`]'s stop came first. The command was
    /// signalled and its channel closed.
    #[error("the command was stopped")]
    Stopped,
}

pub(crate) type ExecChannel = Channel<russh::client::Msg>;

impl Connection {
    /// Runs a command without a PTY or stdin on its own channel, within
    /// `limits`. Past the deadline or the output limit the command is sent
    /// `TERM` and its channel closed.
    pub async fn exec(&self, command: &str, limits: ExecLimits) -> Result<ExecOutput, ExecError> {
        self.exec_until(command, limits, std::future::pending())
            .await
    }

    /// [`Self::exec`] that also ends the command, as
    /// [`ExecError::Stopped`], once `stop` completes.
    pub async fn exec_until(
        &self,
        command: &str,
        limits: ExecLimits,
        stop: impl std::future::Future<Output = ()>,
    ) -> Result<ExecOutput, ExecError> {
        let deadline = Instant::now() + limits.timeout;
        // Starting is not raced: a command whose request went out must be ended below.
        let mut channel = self.start_exec(command, deadline).await?;
        let result = tokio::select! {
            biased;
            () = stop => Err(ExecError::Stopped),
            result = timeout_at(deadline, async {
                channel.eof().await?;
                collect(&mut channel, limits.output_limit).await
            }) => result.unwrap_or(Err(ExecError::TimedOut)),
        };
        if result.is_err() {
            end(&channel).await;
        }
        result
    }

    /// Starts a long-running command whose stdin and output the caller
    /// uses itself, e.g. a sampler. Only starting it is bounded here; the
    /// caller bounds each exchange and ends the channel.
    pub(crate) async fn open_exec(
        &self,
        command: &str,
        start_timeout: Duration,
    ) -> Result<ExecChannel, ExecError> {
        self.start_exec(command, Instant::now() + start_timeout)
            .await
    }

    /// Starts a command that streams through its stdin or stdout, e.g. an
    /// archive. Only starting it is bounded here; the caller bounds each
    /// read and write and [`ExecStream::finish`]. Dropping the stream sends
    /// the command `TERM` and closes its channel.
    pub(crate) async fn open_exec_stream(
        &self,
        command: &str,
        start_timeout: Duration,
    ) -> Result<ExecStream, ExecError> {
        let mut channel = self.open_exec(command, start_timeout).await?;
        let stdin: Box<dyn AsyncWrite + Send + Unpin> = Box::new(channel.make_writer());
        let (stdout_tx, stdout) = tokio::io::duplex(STREAM_BUFFER);
        let (abort, mut aborted) = oneshot::channel::<()>();
        let (done_tx, done) = oneshot::channel();
        tokio::spawn(async move {
            let result = tokio::select! {
                biased;
                _ = &mut aborted => {
                    end(&channel).await;
                    Err(ExecError::TimedOut)
                }
                result = pump(&mut channel, stdout_tx) => result,
            };
            let _ = done_tx.send(result);
        });
        Ok(ExecStream {
            stdin: Some(stdin),
            stdout: Some(stdout),
            done,
            _abort: abort,
        })
    }

    async fn start_exec(&self, command: &str, deadline: Instant) -> Result<ExecChannel, ExecError> {
        let channel = timeout_at(deadline, self.open_session_channel())
            .await
            .map_err(|_| ExecError::TimedOut)??;
        let started = timeout_at(deadline, channel.exec(true, command)).await;
        let error = match started {
            Ok(Ok(())) => return Ok(channel),
            Ok(Err(error)) => error.into(),
            Err(_) => ExecError::TimedOut,
        };
        end(&channel).await;
        Err(error)
    }
}

/// What an [`ExecStream`]'s stdout may hold before the command waits for
/// the reader.
const STREAM_BUFFER: usize = 256 * 1024;

/// The most stderr an [`ExecStream`] keeps.
const STREAM_STDERR_LIMIT: usize = 64 * 1024;

/// A running command from [`Connection::open_exec_stream`].
pub(crate) struct ExecStream {
    stdin: Option<Box<dyn AsyncWrite + Send + Unpin>>,
    stdout: Option<DuplexStream>,
    done: oneshot::Receiver<Result<ExecOutput, ExecError>>,
    /// Dropped with the stream, which ends the command.
    _abort: oneshot::Sender<()>,
}

impl ExecStream {
    /// The command's stdin; shutting it down sends end of file.
    pub(crate) fn take_stdin(&mut self) -> Box<dyn AsyncWrite + Send + Unpin> {
        self.stdin.take().expect("stdin is taken once")
    }

    /// The command's stdout. Read it, or it holds the command once
    /// [`STREAM_BUFFER`] bytes wait.
    pub(crate) fn take_stdout(&mut self) -> DuplexStream {
        self.stdout.take().expect("stdout is taken once")
    }

    /// Waits for the exit status; `stdout` is empty in the result (it went
    /// to [`Self::take_stdout`]) and `stderr` holds at most 64 KiB.
    pub(crate) async fn finish(self, within: Duration) -> Result<ExecOutput, ExecError> {
        let Self {
            done,
            _abort: abort,
            ..
        } = self;
        let result = timeout(within, done)
            .await
            .map_err(|_| ExecError::TimedOut)?
            .unwrap_or(Err(ExecError::MissingExitStatus));
        drop(abort);
        result
    }
}

async fn pump(channel: &mut ExecChannel, stdout: DuplexStream) -> Result<ExecOutput, ExecError> {
    let mut stdout = Some(stdout);
    let mut stderr = Vec::new();
    let mut status = None;
    let mut signal = None;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } => {
                if let Some(out) = &mut stdout {
                    // A reader that went away no longer wants the output.
                    if out.write_all(&data).await.is_err() {
                        stdout = None;
                    }
                }
            }
            ChannelMsg::ExtendedData { data, ext: 1 } => {
                let room = STREAM_STDERR_LIMIT.saturating_sub(stderr.len());
                stderr.extend_from_slice(&data[..data.len().min(room)]);
            }
            ChannelMsg::Failure => return Err(russh::Error::RequestDenied.into()),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            ChannelMsg::ExitSignal { signal_name, .. } => signal = Some(signal_name),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    if let Some(signal) = signal {
        return Err(ExecError::Signalled(signal));
    }
    Ok(ExecOutput {
        stdout: Vec::new(),
        stderr,
        status: status.ok_or(ExecError::MissingExitStatus)?,
    })
}

async fn collect(channel: &mut ExecChannel, output_limit: usize) -> Result<ExecOutput, ExecError> {
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    let mut status = None;
    let mut signal = None;
    while let Some(message) = channel.wait().await {
        let output_len = stdout.len() + stderr.len();
        let (data, stream) = match message {
            ChannelMsg::Data { data } => (data, &mut stdout),
            ChannelMsg::ExtendedData { data, ext: 1 } => (data, &mut stderr),
            ChannelMsg::Failure => return Err(russh::Error::RequestDenied.into()),
            ChannelMsg::ExitStatus { exit_status } => {
                status = Some(exit_status);
                continue;
            }
            ChannelMsg::ExitSignal { signal_name, .. } => {
                signal = Some(signal_name);
                continue;
            }
            ChannelMsg::Close => break,
            _ => continue,
        };
        if output_len + data.len() > output_limit {
            return Err(ExecError::OutputLimit);
        }
        stream.extend_from_slice(&data);
    }
    if let Some(signal) = signal {
        return Err(ExecError::Signalled(signal));
    }
    Ok(ExecOutput {
        stdout,
        stderr,
        status: status.ok_or(ExecError::MissingExitStatus)?,
    })
}

/// Asks the server to end the command, then closes its channel, each step
/// bounded so a frozen server cannot hold the caller.
async fn end(channel: &ExecChannel) {
    let _ = timeout(END_TIMEOUT, channel.signal(Sig::TERM)).await;
    let _ = timeout(END_TIMEOUT, channel.close()).await;
}

/// Quotes text as exactly one shell word across POSIX shells (`sh`, `bash`,
/// `zsh`, `dash`, `ksh`) and `fish`.
///
/// Inside single quotes, POSIX treats every byte literally except `'`, while
/// `fish` additionally interprets `\\` and `\'` (and a trailing `\` before `'`).
/// Emitting `\'` and hazardous `\` runs outside single quotes keeps the quoted
/// word identical in both shell families while leaving ordinary `\x` sequences
/// (like `\0040`) untouched inside single quotes.
pub fn shell_quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('\'');
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\'' => out.push_str(r"'\''"),
            '\\' => {
                let mut count = 1usize;
                while chars.peek() == Some(&'\\') {
                    chars.next();
                    count += 1;
                }
                let hazardous_in_fish = count > 1 || matches!(chars.peek(), None | Some('\''));
                if hazardous_in_fish {
                    out.push('\'');
                    for _ in 0..count {
                        out.push_str(r"\\");
                    }
                    out.push('\'');
                } else {
                    out.push('\\');
                }
            }
            other => out.push(other),
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::shell_quote;

    /// Every command the core runs on a Host goes through the bounded entry
    /// in this file, so no other module may send an exec request itself.
    #[test]
    fn only_the_exec_entry_sends_exec_requests() {
        fn visit(dir: &Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    visit(&path, found);
                } else if path.extension().is_some_and(|ext| ext == "rs")
                    && !path.ends_with("ssh/exec.rs")
                {
                    let text = std::fs::read_to_string(&path).unwrap();
                    if text.contains(".exec(true") || text.contains(".exec(false") {
                        found.push(path.display().to_string());
                    }
                }
            }
        }
        let mut found = Vec::new();
        visit(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut found,
        );
        assert!(found.is_empty(), "unbounded exec requests in {found:?}");
    }

    #[test]
    fn quotes_one_posix_shell_word() {
        for (text, quoted) in [
            ("", "''"),
            ("two words", "'two words'"),
            ("'both\"", r#"''\''both"'"#),
            ("line\nbreak", "'line\nbreak'"),
            ("$HOME `pwd`", "'$HOME `pwd`'"),
            ("-leading", "'-leading'"),
            // Single backslash before non-quote/non-backslash stays inside quotes (valid in POSIX & fish).
            (r"/srv/a\0040b", r"'/srv/a\0040b'"),
            // Backslash runs and `\'` / trailing `\` are emitted outside quotes so fish cannot interpret them.
            (r"a\\b", r"'a'\\\\'b'"),
            (r"trailing\", r"'trailing'\\''"),
            (r"a\' ; id ; #", r"'a'\\''\'' ; id ; #'"),
        ] {
            assert_eq!(shell_quote(text), quoted, "literal {text:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a3_3_shell_quote_round_trips_in_posix_sh_and_is_fish_escape_free() {
        /// Simulates fish's single-quoted / unquoted word tokenizer to prove
        /// `shell_quote(s)` evaluates to the exact original `s` in fish as well.
        fn eval_fish_word(quoted: &str) -> String {
            let mut out = String::new();
            let mut in_single = false;
            let mut chars = quoted.chars();
            while let Some(c) = chars.next() {
                if in_single {
                    if c == '\'' {
                        in_single = false;
                    } else if c == '\\' {
                        match chars.next() {
                            Some('\'') => out.push('\''),
                            Some('\\') => out.push('\\'),
                            Some(other) => {
                                out.push('\\');
                                out.push(other);
                            }
                            None => panic!("unterminated fish single quote in {quoted:?}"),
                        }
                    } else {
                        out.push(c);
                    }
                } else if c == '\'' {
                    in_single = true;
                } else if c == '\\' {
                    out.push(chars.next().expect("dangling backslash outside quotes"));
                } else {
                    panic!("unquoted bare character {c:?} in {quoted:?}");
                }
            }
            assert!(!in_single, "unclosed single quote in {quoted:?}");
            out
        }

        let payloads = [
            "",
            "simple",
            r"a\' ; id ; #",
            r"a\\' ; id ; #",
            r"a\\\' ; id ; #",
            r"trailing\",
            r"trailing\\",
            r"\leading",
            r"\\leading",
            r"'\'\\'\''",
            "/srv/a\\0040b",
            "$HOME `id` $(uname)",
            "line1\nline2",
        ];

        for payload in payloads {
            let quoted = shell_quote(payload);
            assert_eq!(
                eval_fish_word(&quoted),
                payload,
                "fish eval for {payload:?}"
            );

            let output = std::process::Command::new("/bin/sh")
                .args(["-c", &format!("printf '%s' {quoted}")])
                .output()
                .expect("run /bin/sh");
            assert!(output.status.success(), "/bin/sh failed for {payload:?}");
            assert_eq!(
                String::from_utf8(output.stdout).unwrap(),
                payload,
                "/bin/sh eval for {payload:?}"
            );
        }
    }
}
