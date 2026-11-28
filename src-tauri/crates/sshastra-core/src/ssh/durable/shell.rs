//! One Durable Terminal's shell, as the Terminal sees it: `start` on the
//! Host, then the helper's frames over a `direct-streamlocal` channel or the
//! `attach` exec fallback.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use russh::client::Msg;
use russh::{Channel, ChannelMsg};
use sshastra_terminal_helper::protocol::{
    ClientFrame, Decoder, Hello, HelperFrame, Mode, Size, Welcome, MAX_PAYLOAD, VERSION,
};
use tokio::sync::{mpsc, oneshot};

use super::install::{failed, first_line, Installed, COMMAND_TIMEOUT};
use super::{DurableId, DurableUnavailable};
use crate::ssh::shell::ShellEvent;
use crate::ssh::{shell_quote, Connection, ExecLimits};
use crate::terminal::{Result, TerminalError, TerminalSize};

/// The helper answers `HELLO` within 5 s; this leaves room for the network.
const WELCOME_TIMEOUT: Duration = Duration::from_secs(10);
/// How long ending a Durable Terminal waits for the helper's `EXIT`.
const TERMINATE_TIMEOUT: Duration = Duration::from_secs(3);
/// Raw output taken by the Terminal but not yet acknowledged to the helper,
/// at most. It must stay well under the helper's window (`flow::WINDOW`,
/// 1 MiB) so the helper always has room to send after an `ACK`.
const ACK_EVERY: u64 = 128 * 1024;

enum Command {
    Data(Vec<u8>),
    Resize(TerminalSize),
    Ack(u64),
    /// End the shell (`TERMINATE`).
    Terminate,
    /// Leave the shell running and close the channel.
    Detach,
}

/// A shell held by the helper on the Host. Reports [`ShellEvent`]s like a
/// `RemoteShell`: `Exit` when the shell ended, `Lost` when the channel to
/// the helper closed without one (the Connection dropped), after which the
/// shell is still running and can be attached again.
pub(crate) struct DurableShell {
    commands: mpsc::UnboundedSender<Command>,
    pub(crate) reconnect_failure_reported: Arc<AtomicBool>,
    received: Arc<AtomicU64>,
}

impl DurableShell {
    /// Starts a new Durable Terminal `id` of `size` and attaches to it.
    pub(crate) async fn start(
        connection: Arc<Connection>,
        installed: &Installed,
        id: &DurableId,
        size: TerminalSize,
        events: mpsc::Sender<ShellEvent>,
    ) -> Result<Self, DurableUnavailable> {
        let command = format!(
            "{} start {id} {} {}",
            shell_quote(&installed.bin),
            size.cols.max(1),
            size.rows.max(1)
        );
        let output = connection
            .exec(
                &command,
                ExecLimits::within(COMMAND_TIMEOUT).with_output_limit(4096),
            )
            .await
            .map_err(failed("starting the helper"))?;
        let ready = String::from_utf8_lossy(&output.stdout);
        if output.status != 0 || !ready.starts_with("ready ") {
            return Err(DurableUnavailable::Failed {
                reason: format!(
                    "starting the helper: {}",
                    first_line(&output.stderr, "it did not report ready")
                ),
            });
        }
        let (shell, _) = Self::attach(connection, installed, id, 0, size, events).await?;
        Ok(shell)
    }

    /// Attaches to the running Durable Terminal `id`, asking for its output
    /// from raw offset `from` (see the module docs of `durable`).
    pub(crate) async fn attach(
        connection: Arc<Connection>,
        installed: &Installed,
        id: &DurableId,
        from: u64,
        size: TerminalSize,
        events: mpsc::Sender<ShellEvent>,
    ) -> Result<(Self, Welcome), DurableUnavailable> {
        let mut channel = open_channel(&connection, installed, id).await?;
        let mut hello = Vec::new();
        ClientFrame::Hello(Hello {
            version: VERSION,
            mode: Mode::Attach,
            from,
            size: Size {
                cols: size.cols,
                rows: size.rows,
            },
        })
        .encode(&mut hello);
        let attach_failed = |reason: String| DurableUnavailable::Failed {
            reason: format!("attaching to the helper: {reason}"),
        };
        channel
            .data_bytes(hello)
            .await
            .map_err(|e| attach_failed(e.to_string()))?;
        let mut decoder = Decoder::new();
        let welcome = tokio::time::timeout(WELCOME_TIMEOUT, welcome(&mut channel, &mut decoder))
            .await
            .map_err(|_| attach_failed("the helper did not answer".into()))?
            .map_err(attach_failed)?;
        let received = Arc::new(AtomicU64::new(welcome.start));
        let shell = run(
            connection,
            channel,
            decoder,
            welcome.start,
            Arc::clone(&received),
            events,
        );
        Ok((
            Self {
                commands: shell.0,
                reconnect_failure_reported: shell.1,
                received,
            },
            welcome,
        ))
    }

    /// The raw offset after the last output byte received from the helper.
    #[allow(dead_code)] // The reattach after a drop (ticket 313) asks from here.
    pub(crate) fn received(&self) -> u64 {
        self.received.load(Ordering::Acquire)
    }

    fn send(&self, command: Command) -> Result<()> {
        self.commands
            .send(command)
            .map_err(|_| TerminalError::Io("the Durable Terminal has ended".into()))
    }

    pub(crate) fn write(&self, data: &[u8]) -> Result<()> {
        self.send(Command::Data(data.to_vec()))
    }

    pub(crate) fn resize(&self, size: TerminalSize) -> Result<()> {
        self.send(Command::Resize(size))
    }

    /// Ends the shell on the Host.
    pub(crate) fn terminate(&self) -> Result<()> {
        let _ = self.send(Command::Terminate);
        Ok(())
    }

    /// Leaves the shell running on the Host.
    pub(crate) fn detach(&self) {
        let _ = self.send(Command::Detach);
    }
}

/// A `direct-streamlocal` channel to the helper's socket, or the `attach`
/// exec fallback once the server refused one on this Connection.
async fn open_channel(
    connection: &Connection,
    installed: &Installed,
    id: &DurableId,
) -> Result<Channel<Msg>, DurableUnavailable> {
    if !connection.durable.exec_fallback() {
        let opened = tokio::time::timeout(
            COMMAND_TIMEOUT,
            connection.open_direct_streamlocal(&installed.socket(id)),
        )
        .await;
        match opened {
            Ok(Ok(channel)) => return Ok(channel),
            Ok(Err(russh::Error::ChannelOpenFailure(reason))) => {
                log::info!("durable terminal streamlocal refused reason={reason:?}; using exec");
                connection.durable.use_exec_fallback();
            }
            Ok(Err(error)) => {
                return Err(DurableUnavailable::Failed {
                    reason: format!("opening the helper's socket: {error}"),
                })
            }
            Err(_) => {
                return Err(DurableUnavailable::Failed {
                    reason: "opening the helper's socket did not finish in time".into(),
                })
            }
        }
    }
    let command = format!("{} attach {id}", shell_quote(&installed.bin));
    connection
        .open_exec(&command, COMMAND_TIMEOUT)
        .await
        .map_err(failed("attaching to the helper"))
}

/// Reads until the helper's `WELCOME`. An exec fallback that fails reports
/// its reason on stderr.
async fn welcome(
    channel: &mut Channel<Msg>,
    decoder: &mut Decoder,
) -> std::result::Result<Welcome, String> {
    let mut stderr = Vec::new();
    loop {
        match decoder.next_helper() {
            Ok(Some(HelperFrame::Welcome(welcome))) => return Ok(welcome),
            Ok(Some(HelperFrame::Error(reason))) => return Err(reason),
            Ok(Some(other)) => return Err(format!("unexpected frame {other:?}")),
            Ok(None) => {}
            Err(error) => return Err(error.to_string()),
        }
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => decoder.push(&data),
            Some(ChannelMsg::ExtendedData { data, .. }) => stderr.extend_from_slice(&data),
            Some(ChannelMsg::Close | ChannelMsg::Eof) | None => {
                return Err(first_line(&stderr, "the helper closed the connection"))
            }
            Some(_) => {}
        }
    }
}

type Handles = (mpsc::UnboundedSender<Command>, Arc<AtomicBool>);

fn run(
    connection: Arc<Connection>,
    channel: Channel<Msg>,
    mut decoder: Decoder,
    start: u64,
    received: Arc<AtomicU64>,
    events: mpsc::Sender<ShellEvent>,
) -> Handles {
    let (mut reader, writer) = channel.split();
    let (commands, mut rx) = mpsc::unbounded_channel();
    let (ended_tx, mut ended_rx) = oneshot::channel::<()>();
    let (closed_tx, mut closed_rx) = oneshot::channel::<()>();
    let acks = commands.clone();

    tokio::spawn(async move {
        let mut acked = start;
        let mut code = None;
        let mut taken_over = false;
        let mut take = |frame: HelperFrame| match frame {
            HelperFrame::Output { offset, bytes } => Some((offset, bytes)),
            HelperFrame::Exit(exit) => {
                code = Some(exit as u32);
                None
            }
            HelperFrame::TakenOver => {
                taken_over = true;
                None
            }
            HelperFrame::Error(reason) => {
                log::warn!("durable terminal helper error: {reason}");
                None
            }
            HelperFrame::Welcome(_) => None,
        };
        'read: loop {
            loop {
                let frame = match decoder.next_helper() {
                    Ok(Some(frame)) => frame,
                    Ok(None) => break,
                    Err(error) => {
                        log::warn!("durable terminal frame error: {error}");
                        break 'read;
                    }
                };
                let Some((offset, bytes)) = take(frame) else {
                    continue;
                };
                let end = offset + bytes.len() as u64;
                received.store(end, Ordering::Release);
                // Waits while the Terminal holds back: no ACK, so the helper
                // stops sending and then stops reading the PTY.
                if events.send(ShellEvent::Output(bytes)).await.is_err() {
                    break 'read;
                }
                if end.saturating_sub(acked) >= ACK_EVERY {
                    acked = end;
                    let _ = acks.send(Command::Ack(end));
                }
            }
            let msg = tokio::select! {
                msg = reader.wait() => msg,
                _ = &mut closed_rx => break,
            };
            match msg {
                Some(ChannelMsg::Data { data }) => decoder.push(&data),
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    log::warn!("durable terminal attach: {}", first_line(&data, ""));
                }
                Some(ChannelMsg::Close) | None => break,
                Some(_) => {}
            }
        }
        let last = match code {
            Some(code) => ShellEvent::Exit { code: Some(code) },
            // Attached elsewhere: this Terminal ends here.
            None if taken_over => ShellEvent::Exit { code: None },
            // The Connection or the channel dropped; the shell may still run.
            None => ShellEvent::Lost,
        };
        let _ = events.send(last).await;
        drop(ended_tx);
    });

    let reconnect_failure_reported = Arc::clone(&connection.reconnect_failure_reported);
    tokio::spawn(async move {
        // Holding the Connection keeps it open as long as this shell is.
        let _connection = connection;
        let _closed_tx = closed_tx;
        loop {
            let command = tokio::select! {
                command = rx.recv() => command.unwrap_or(Command::Detach),
                _ = &mut ended_rx => break,
            };
            let mut frame = Vec::new();
            match command {
                Command::Data(bytes) => {
                    for chunk in bytes.chunks(MAX_PAYLOAD) {
                        ClientFrame::Input(chunk.to_vec()).encode(&mut frame);
                    }
                }
                Command::Resize(size) => ClientFrame::Resize(Size {
                    cols: size.cols,
                    rows: size.rows,
                })
                .encode(&mut frame),
                Command::Ack(offset) => ClientFrame::Ack(offset).encode(&mut frame),
                Command::Terminate => {
                    ClientFrame::Terminate.encode(&mut frame);
                    if writer.data_bytes(frame).await.is_ok() {
                        // The helper hangs up the shell and sends EXIT.
                        let _ = tokio::time::timeout(TERMINATE_TIMEOUT, &mut ended_rx).await;
                    }
                    let _ = writer.close().await;
                    break;
                }
                Command::Detach => {
                    let _ = writer.eof().await;
                    let _ = writer.close().await;
                    break;
                }
            }
            if writer.data_bytes(frame).await.is_err() {
                break;
            }
        }
    });
    (commands, reconnect_failure_reported)
}
