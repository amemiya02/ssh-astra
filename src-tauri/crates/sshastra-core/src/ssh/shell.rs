//! A remote Terminal: an interactive shell channel with a PTY.

use std::sync::{atomic::AtomicBool, Arc};
use std::time::Duration;

use russh::client::Msg;
use russh::{Channel, ChannelMsg};
use tokio::sync::{mpsc, oneshot, watch};

use super::x11::{Grant, ShellX11, X11Problem};
use super::{ConnectError, Connection};
use crate::hosts::{EnvironmentVariable, Host};
use crate::terminal::{Result, Terminal, TerminalError, TerminalSize};

/// The `TERM` a shell gets unless its Host sets another.
pub const DEFAULT_TERM: &str = "xterm-256color";

/// What a new shell channel asks for before the shell starts: its `TERM`
/// and environment variables (a Host's Terminal options).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ShellSetup {
    /// `None` is [`DEFAULT_TERM`].
    pub term: Option<String>,
    /// Each sent as an SSH environment request, in order.
    pub environment: Vec<EnvironmentVariable>,
}

impl ShellSetup {
    pub fn for_host(host: &Host) -> Self {
        Self {
            term: host.terminal.terminal_type.clone(),
            environment: host.terminal.environment.clone(),
        }
    }
}

enum Command {
    Data(Vec<u8>),
    Resize(TerminalSize),
    Close,
}

/// What a [`RemoteShell`] reports. `Exit` or `Lost` comes last.
#[derive(Debug)]
pub(crate) enum ShellEvent {
    Output(Vec<u8>),
    /// A Durable Terminal's output skipped this many bytes, overwritten on
    /// the Host before they were received.
    Missing(u64),
    /// The shell ended (or was closed).
    Exit {
        code: Option<u32>,
    },
    /// The Connection under it dropped: the shell is gone without a word.
    Lost,
}

/// A shell on a remote Host over a Connection. Implements [`Terminal`], so it
/// lives in the same TerminalRegistry as Local terminals.
pub struct RemoteShell {
    commands: mpsc::UnboundedSender<Command>,
    pub(super) reconnect_failure_reported: Arc<AtomicBool>,
    /// The names of the environment variables the server refused.
    pub(super) refused_environment: Vec<String>,
    /// Why this shell's X11 programs cannot show their windows, if its Host
    /// has X11 forwarding on.
    pub(super) x11_problem: Option<X11Problem>,
    /// Lets its X11 programs through. Dropped as soon as it is asked to
    /// close: a server that takes no input may keep the shell from ending.
    x11: Option<Grant>,
    /// Dropped along with it, so input the server does not take is given up.
    open: Option<watch::Sender<()>>,
}

/// How long input that waits for the server may still take to be sent once
/// the shell is asked to close.
const CLOSE_GRACE: Duration = Duration::from_secs(1);

/// Shell events waiting for the Terminal to take them. While the Terminal
/// holds back (its screen is behind), the reader stops reading the channel.
pub(super) const SHELL_EVENT_QUEUE: usize = 4;

pub(super) async fn start(
    connection: Arc<Connection>,
    channel: Channel<Msg>,
    size: TerminalSize,
    events: mpsc::Sender<ShellEvent>,
    setup: &ShellSetup,
    x11: ShellX11,
) -> Result<RemoteShell, ConnectError> {
    let mut channel = channel;
    let refused_environment = send_environment(&mut channel, &setup.environment).await?;
    let term = setup.term.as_deref().unwrap_or(DEFAULT_TERM);
    channel
        .request_pty(false, term, size.cols.into(), size.rows.into(), 0, 0, &[])
        .await?;
    channel.request_shell(false).await?;
    let (mut reader, writer) = channel.split();
    let (ended_tx, mut ended_rx) = oneshot::channel::<()>();
    // russh drops the server's reply to a close we started, so the writer
    // tells the reader directly when it closed the channel.
    let (closed_tx, mut closed_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        let mut code = None;
        let lost = loop {
            let msg = tokio::select! {
                msg = reader.wait() => msg,
                _ = &mut closed_rx => break false,
            };
            // The channel's messages stop without a Close only when the
            // whole Connection is gone.
            let Some(msg) = msg else { break true };
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    if events
                        .send(ShellEvent::Output(data.to_vec()))
                        .await
                        .is_err()
                    {
                        // Nobody takes this shell's events any more.
                        break false;
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                ChannelMsg::Close => break false,
                _ => {}
            }
        };
        // An exit status that made it through is the shell's own ending.
        let last = if lost && code.is_none() {
            ShellEvent::Lost
        } else {
            ShellEvent::Exit { code }
        };
        let _ = events.send(last).await;
        drop(ended_tx);
    });

    let (commands, mut rx) = mpsc::unbounded_channel();
    let x11_grant = x11.grant.clone();
    let (open, mut closing) = watch::channel(());
    let reconnect_failure_reported = Arc::clone(&connection.reconnect_failure_reported);
    tokio::spawn(async move {
        // Holding the Connection keeps it open as long as this shell is.
        let _connection = connection;
        // X11 forwarding ends with the shell it was asked for.
        let _x11 = x11_grant;
        let _closed_tx = closed_tx;
        loop {
            let command = tokio::select! {
                command = rx.recv() => command.unwrap_or(Command::Close),
                _ = &mut ended_rx => break,
            };
            // Failures mean the channel is gone; the reader reports the exit.
            let sent = match command {
                Command::Data(bytes) => tokio::select! {
                    sent = writer.data_bytes(bytes) => sent,
                    _ = &mut ended_rx => break,
                    // Waiting on would keep the Connection, and the X11
                    // programs on it, for as long as the server likes.
                    () = async {
                        // Nothing is ever sent: this waits for its end.
                        let _ = closing.changed().await;
                        tokio::time::sleep(CLOSE_GRACE).await;
                    } => break,
                },
                Command::Resize(size) => {
                    writer
                        .window_change(size.cols.into(), size.rows.into(), 0, 0)
                        .await
                }
                Command::Close => break,
            };
            if sent.is_err() {
                break;
            }
        }
        // However it ended: the server would keep a shell nobody closed.
        // One it closed itself is not closed again.
        let _ = writer.close().await;
    });

    Ok(RemoteShell {
        commands,
        reconnect_failure_reported,
        refused_environment,
        x11_problem: x11.problem,
        x11: x11.grant,
        open: Some(open),
    })
}

/// The server's answer to the request just sent on `channel` with a reply
/// wanted, before its shell starts.
pub(super) async fn request_accepted(channel: &mut Channel<Msg>) -> Result<bool, russh::Error> {
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Success => return Ok(true),
            ChannelMsg::Failure => return Ok(false),
            ChannelMsg::Close | ChannelMsg::Eof => break,
            _ => {}
        }
    }
    Err(russh::Error::Disconnect)
}

/// Asks the server to set each variable, waiting for each answer; returns
/// the names it refused (OpenSSH accepts only those its `AcceptEnv` names).
async fn send_environment(
    channel: &mut Channel<Msg>,
    environment: &[EnvironmentVariable],
) -> Result<Vec<String>, ConnectError> {
    let mut refused = Vec::new();
    for variable in environment {
        channel
            .set_env(true, variable.name.as_str(), variable.value.as_str())
            .await?;
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => break,
                Some(ChannelMsg::Failure) => {
                    refused.push(variable.name.clone());
                    break;
                }
                Some(_) => {}
                None => {
                    return Err(ConnectError::Protocol(
                        "the shell channel closed while setting its environment".into(),
                    ))
                }
            }
        }
    }
    Ok(refused)
}

impl RemoteShell {
    fn send(&self, command: Command) -> Result<()> {
        self.commands
            .send(command)
            .map_err(|_| TerminalError::Io("the remote shell has ended".into()))
    }
}

impl Terminal for RemoteShell {
    fn write(&mut self, data: &[u8]) -> Result<()> {
        self.send(Command::Data(data.to_vec()))
    }

    fn resize(&mut self, size: TerminalSize) -> Result<()> {
        self.send(Command::Resize(size))
    }

    fn close(&mut self) -> Result<()> {
        self.x11 = None;
        self.open = None;
        // Already ended is fine: the Exit event has been (or will be) sent.
        let _ = self.send(Command::Close);
        Ok(())
    }
}
