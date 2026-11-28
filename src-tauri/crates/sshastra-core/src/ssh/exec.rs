//! The one way the core runs a command on a Host: every exec has a deadline.

use std::time::Duration;

use russh::{Channel, ChannelMsg, Sig};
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
}

pub(crate) type ExecChannel = Channel<russh::client::Msg>;

impl Connection {
    /// Runs a command without a PTY or stdin on its own channel, within
    /// `limits`. Past the deadline or the output limit the command is sent
    /// `TERM` and its channel closed.
    pub async fn exec(&self, command: &str, limits: ExecLimits) -> Result<ExecOutput, ExecError> {
        let deadline = Instant::now() + limits.timeout;
        let mut channel = self.start_exec(command, deadline).await?;
        let result = timeout_at(deadline, async {
            channel.eof().await?;
            collect(&mut channel, limits.output_limit).await
        })
        .await
        .unwrap_or(Err(ExecError::TimedOut));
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

/// Quotes text as exactly one POSIX shell word. The caller still controls
/// how the receiving program distinguishes a filename from an option.
pub fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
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
        ] {
            assert_eq!(shell_quote(text), quoted, "literal {text:?}");
        }
    }
}
