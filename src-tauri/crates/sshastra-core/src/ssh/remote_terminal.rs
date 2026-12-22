//! A remote Terminal that outlives its Connection dropping.
//!
//! When the Connection under its shell drops (the server went away, or
//! keepalives went unanswered), the Terminal reports
//! [`ConnectionState::Reconnecting`], connects again after a growing delay
//! (a few times), and on success starts a new shell in the same Terminal and
//! reports [`ConnectionState::Connected`]. The old shell's processes are gone.
//! When every try fails it reports [`ConnectionState::Disconnected`] and waits
//! for a manual retry or, after a transient failure, a focus or wake event.
//!
//! With ShellIntegration on ([`RemoteTerminalOptions::shell_integration`]),
//! every shell it starts, the first and each after a reconnect, gets the
//! prompt hook typed in at its first prompt. It reports the current directory
//! and shell markers. A shell that shows no prompt in time, runs inside tmux
//! or screen, or whose login shell is restricted or not one the app can
//! identify gets nothing typed in, and the Terminal says why.
//! The configured post-login command runs in each new shell after startup.
//! A split Terminal also changes to its inherited directory in its first shell,
//! otherwise to its Host's start directory
//! ([`RemoteTerminalOptions::start_directory`]), before the post-login
//! commands. After a reconnect the new shell restores the last reported
//! directory, or changes to the start directory when none was reported.
//! A new shell channel asks for the Host's `TERM` and environment variables
//! ([`RemoteTerminalOptions::shell`]); the ones the server refuses are
//! reported as [`TerminalEvent::EnvironmentRefused`]. A Durable Terminal's
//! shell, started by the helper, gets neither.
//!
//! A Durable Terminal ([`RemoteTerminalOptions::durable`], ADR 0004) runs its
//! shell under the helper on the Host instead of on a session channel. After
//! a reconnect it attaches to the same shell again from the raw offset it had
//! received, types nothing into it, and reports [`ConnectionState::Resumed`];
//! output the helper had to drop meanwhile is a [`TerminalEvent::OutputGap`].
//! If the shell ended meanwhile, the Terminal ends with its exit code instead
//! of starting a new one. A restarted app attaches with
//! [`RemoteTerminalOptions::resume_from`]. Where the Host cannot run the
//! helper, it runs as an ordinary Terminal and [`RemoteTerminal::durable`]
//! says why.

use std::collections::VecDeque;
use std::fmt::Write as _;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use tokio::time::Instant;

use tokio::sync::{mpsc, oneshot, watch};

use super::durable::{
    self, AttachError, DurableId, DurableResume, DurableShell, DurableUnavailable, OffsetTable,
};
use super::progress::HopProgress;
use super::shell::{ShellEvent, ShellSetup};
use super::x11::X11Problem;
use super::{
    health::EchoWait, shell_quote, BoxFuture, ConnectError, ConnectStage, Connection,
    ConnectionHealth, ExecLimits, Prompter, RemoteShell, ServerParting,
};
use crate::hosts::Host;
use crate::terminal::tmux::client::{ResumeStart, TmuxClient};
use crate::terminal::tmux::{PaneId, Piece, TmuxEvent, TmuxReply, TmuxSession, TmuxView};
use crate::terminal::{
    split_login_commands, ConnectionState, IdleKeepalive, IdlePrompt, InTerminalTransfer,
    LoginCommand, LoginRun, LoginShell, LoginStep, MarkerCheck, OutputBuffer, OutputDecoder,
    OutputFlow, Result, ShellIntegrationEvent, ShellIntegrationStatus, ShellOutput, ShellScreen,
    ShellSyntax, Terminal, TerminalBackspace, TerminalCharset, TerminalDelete, TerminalError,
    TerminalEvent, TerminalSize, TransferFilter, TransferStep,
};
use sshastra_terminal_helper::protocol::Welcome;

/// How a [`RemoteTerminal`] retries a dropped Connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReconnectPolicy {
    /// Automatic tries before giving up.
    pub attempts: u32,
    /// The wait before the first try; it doubles before each next one.
    pub first_delay: Duration,
}

impl Default for ReconnectPolicy {
    /// Three tries, after about 1 s, 2 s and 4 s.
    fn default() -> Self {
        Self {
            attempts: 3,
            first_delay: Duration::from_secs(1),
        }
    }
}

/// How long a dropped Connection's end may take to say whether the server
/// ended it on purpose (its disconnect message is read as the transport
/// ends, so this is a bound, not a delay).
const PARTING_WAIT: Duration = Duration::from_millis(500);

/// The longest wait before one automatic reconnect try.
pub const MAX_RECONNECT_DELAY: Duration = Duration::from_secs(60);

impl ReconnectPolicy {
    /// The wait before automatic try `attempt` (from 1): `first_delay`
    /// doubled for each earlier try, capped at [`MAX_RECONNECT_DELAY`], then
    /// spread up to a quarter either way by `random` (0 to 1; 0.5 is the
    /// middle), so Terminals that lost their Connections together do not all
    /// knock on the server at the same moment.
    pub fn delay(&self, attempt: u32, random: f64) -> Duration {
        let doublings = attempt.saturating_sub(1).min(31);
        let base = self
            .first_delay
            .saturating_mul(1 << doublings)
            .min(MAX_RECONNECT_DELAY);
        let random = if random.is_nan() {
            0.5
        } else {
            random.clamp(0.0, 1.0)
        };
        base.mul_f64(0.75 + random / 2.0)
    }
}

/// A random number from 0 to 1 for [`ReconnectPolicy::delay`].
fn jitter() -> f64 {
    let mut bytes = [0; 4];
    if getrandom::fill(&mut bytes).is_err() {
        return 0.5;
    }
    f64::from(u32::from_le_bytes(bytes)) / f64::from(u32::MAX)
}

/// How a [`RemoteTerminal`] runs its shells.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RemoteTerminalOptions {
    pub reconnect: ReconnectPolicy,
    /// Type the ShellIntegration hook into each new shell and report its
    /// directory (`terminal::injection`).
    pub shell_integration: bool,
    /// Commands typed into every new shell after startup
    /// (`terminal::LoginCommand`): not into a Durable Terminal's shell
    /// attached to again.
    pub post_login_commands: Vec<LoginCommand>,
    /// Working directory inherited when a new Terminal is split from another.
    /// It takes the place of `start_directory` in the first shell.
    pub initial_cwd: Option<String>,
    /// The Host's start directory (absolute, `~` or `~/…`): every new shell
    /// changes to it before the post-login commands, unless it restores a
    /// directory after a reconnect.
    pub start_directory: Option<String>,
    /// `TERM` and environment variables asked for by every new shell channel.
    pub shell: ShellSetup,
    /// What the Delete key sends.
    pub delete: TerminalDelete,
    /// Character set for the shell's input and output.
    pub charset: TerminalCharset,
    /// Byte sent for the Backspace key.
    pub backspace: TerminalBackspace,
    /// Holds back reading the shell while the screen is behind. The default
    /// never pauses.
    pub flow: OutputFlow,
    /// Run the shell as this Durable Terminal on the Host (ADR 0004).
    pub durable: Option<DurableId>,
    /// With `durable`: that Durable Terminal already runs (the app
    /// restarted), so attach to it from this raw offset (the `from` of an
    /// earlier [`TerminalEvent::Durable`]) instead of starting it. Its output
    /// from there is replayed between [`TerminalEvent::Replaying`] events. If
    /// it has ended, the Terminal ends at once with its exit code. `0`
    /// replays all the helper holds (a Durable Terminal attached to from the
    /// Host's list); with Shell integration on, what comes before the hook's
    /// ready marker stays hidden.
    pub resume_from: Option<u64>,
    /// With `resume_from` taken from a saved screen
    /// ([`RemoteTerminal::resume_at`]): whether Shell integration was on in
    /// the shell there. Its markers are then read from the first replayed
    /// byte instead of waiting for the hook's ready marker. `None` replays
    /// from the hook's startup as described above.
    pub resume_integrated: Option<bool>,
    /// With `resume_from`: the check value of the Shell integration hook
    /// running in that shell (an earlier [`TerminalEvent::Durable`]'s). Its
    /// markers' command lines are trusted only with it; `None` reads them
    /// all as untrusted.
    pub resume_check: Option<MarkerCheck>,
    /// The buffer that records this Terminal's screen output. A Durable
    /// Terminal then keeps which raw offset each screen offset came from, so
    /// a saved screen knows where the output goes on
    /// ([`RemoteTerminal::resume_at`]).
    pub screen: Option<OutputBuffer>,
    /// Run In-terminal transfers (`tsz`) started in the shell. Off by
    /// default: their trigger lines are shown like other output.
    pub in_terminal_transfer: InTerminalTransfer,
    /// The tmux session a restarted app's tmux view showed in this Terminal
    /// (an earlier [`TmuxEvent::Session`]): the first new shell attaches to
    /// it again, as after a dropped Connection. Not for a Durable Terminal
    /// attached to again, whose shell still runs tmux.
    pub tmux_session: Option<TmuxSession>,
    /// Idle keepalive ([`IdleKeepalive`]): with Shell integration running,
    /// an empty line typed (its reply hidden) at an idle empty prompt
    /// after this long without activity. `None` is off.
    pub idle_keepalive: Option<Duration>,
}

impl RemoteTerminalOptions {
    pub fn for_host(host: &Host, shell_integration: bool) -> Self {
        Self {
            shell_integration,
            post_login_commands: host.post_login_commands.clone(),
            charset: host.terminal_charset.unwrap_or_default(),
            backspace: host.terminal_backspace.unwrap_or_default(),
            start_directory: host
                .terminal
                .start_directory(host.default_directory.as_deref()),
            shell: ShellSetup::for_host(host),
            delete: host.terminal.terminal_delete.unwrap_or_default(),
            idle_keepalive: host
                .terminal
                .idle_keepalive_seconds
                .map(|seconds| Duration::from_secs(seconds.into())),
            ..Self::default()
        }
    }
}

enum Command {
    Data(Vec<u8>),
    ConnectionData {
        generation: u64,
        input: Vec<u8>,
    },
    FollowDirectory {
        prompt_id: u64,
        path: String,
    },
    /// Broadcast types into this Terminal, or stopped.
    Broadcasting(bool),
    /// Browse mode is on in this Terminal's view, or off.
    Browsing(bool),
    /// A tmux command line for tmux view, with its newline, and who waits
    /// for its reply.
    Tmux(Vec<u8>, oneshot::Sender<TmuxReply>),
    /// Fetch a tmux pane's history ([`TmuxEvent::History`]).
    TmuxHistory(PaneId, oneshot::Sender<TmuxReply>),
    UploadAtPrompt {
        prompt_id: u64,
        paths: Vec<std::path::PathBuf>,
        folders: bool,
    },
    ObserveIdlePrompt(oneshot::Sender<IdlePrompt>),
    Resize(TerminalSize),
    Reconnect,
    Close,
    /// The [`RemoteTerminal`] was dropped without closing (the app quits).
    Detach,
}

/// A shell on a remote Host that reconnects when its Connection drops; see
/// the module docs. Its events go to the sink given to [`Self::open`],
/// including [`TerminalEvent::Connection`] changes.
pub struct RemoteTerminal {
    commands: mpsc::UnboundedSender<Command>,
    durable: Option<DurableStatus>,
    /// A Durable Terminal's screen offsets to raw offsets.
    offsets: Option<(DurableId, OffsetTable)>,
    retry_on_focus_or_wake: watch::Sender<bool>,
    connection: watch::Receiver<Option<(u64, Weak<Connection>)>>,
    charset: TerminalCharset,
    backspace: TerminalBackspace,
    delete: TerminalDelete,
}

/// Whether a Terminal asked to be a Durable Terminal became one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DurableStatus {
    /// Its shell runs under the helper on the Host.
    Durable(DurableId),
    /// It runs as an ordinary Terminal, for this reason.
    Unavailable(DurableUnavailable),
}

impl RemoteTerminal {
    /// Connects with `connect` and starts a shell of `size`, without
    /// ShellIntegration. `connect` is called again for every reconnect; it
    /// returns the Host's shared Connection (e.g. through
    /// `ConnectionManager::connect_through`).
    pub async fn open<C, Fut, F>(
        connect: C,
        policy: ReconnectPolicy,
        size: TerminalSize,
        sink: F,
    ) -> Result<Self, ConnectError>
    where
        C: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Arc<Connection>, ConnectError>> + Send + 'static,
        F: FnMut(TerminalEvent) + Send + 'static,
    {
        let options = RemoteTerminalOptions {
            reconnect: policy,
            ..RemoteTerminalOptions::default()
        };
        Self::open_with(connect, options, size, sink).await
    }

    /// Like [`open`](Self::open), with every option.
    pub async fn open_with<C, Fut, F>(
        connect: C,
        options: RemoteTerminalOptions,
        size: TerminalSize,
        sink: F,
    ) -> Result<Self, ConnectError>
    where
        C: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Arc<Connection>, ConnectError>> + Send + 'static,
        F: FnMut(TerminalEvent) + Send + 'static,
    {
        Self::open_inner(connect, options, size, sink, None).await
    }

    /// Like [`open_with`](Self::open_with), reporting progress when opening
    /// the initial shell and each replacement shell. The `connect` callback
    /// reports the Connection steps.
    pub async fn open_with_progress<C, Fut, F>(
        connect: C,
        options: RemoteTerminalOptions,
        size: TerminalSize,
        sink: F,
        host: Host,
        prompter: Arc<dyn Prompter>,
    ) -> Result<Self, ConnectError>
    where
        C: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Arc<Connection>, ConnectError>> + Send + 'static,
        F: FnMut(TerminalEvent) + Send + 'static,
    {
        Self::open_inner(connect, options, size, sink, Some((host, prompter))).await
    }

    async fn open_inner<C, Fut, F>(
        connect: C,
        options: RemoteTerminalOptions,
        size: TerminalSize,
        sink: F,
        progress: Option<ShellProgress>,
    ) -> Result<Self, ConnectError>
    where
        C: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Arc<Connection>, ConnectError>> + Send + 'static,
        F: FnMut(TerminalEvent) + Send + 'static,
    {
        // The first command goes with the startup line when it can.
        let (post_login, login_commands) = split_login_commands(&options.post_login_commands);
        let start_directory = options
            .start_directory
            .filter(|cwd| builtin_shell_cd(cwd, ShellSyntax::Posix).is_some());
        let startup_directory = options
            .initial_cwd
            .filter(|cwd| encode_shell_directory(cwd).is_some())
            .map(StartupDirectory::Split)
            .or_else(|| start_directory.clone().map(StartupDirectory::Start));
        let (shell_tx, shell_events) = mpsc::channel(super::shell::SHELL_EVENT_QUEUE);
        let connection = connect().await?;
        let mut opening = Opening::Started;
        let (shell, durable) = match options.durable {
            Some(id) => {
                match open_durable(
                    &connection,
                    &id,
                    options.resume_from,
                    size,
                    &shell_tx,
                    progress.as_ref(),
                )
                .await
                {
                    Ok((shell, installed, opened)) => {
                        opening = opened;
                        (shell, Some((id, Ok(installed))))
                    }
                    Err(DurableStart::Unavailable(reason)) => {
                        log::warn!("Durable Terminal unavailable: {reason}");
                        let shell = start_shell(
                            &connection,
                            size,
                            &shell_tx,
                            progress.as_ref(),
                            &options.shell,
                        )
                        .await?;
                        (Some(shell), Some((id, Err(reason))))
                    }
                    Err(DurableStart::Connection(e)) => return Err(e),
                }
            }
            None => (
                Some(
                    start_shell(
                        &connection,
                        size,
                        &shell_tx,
                        progress.as_ref(),
                        &options.shell,
                    )
                    .await?,
                ),
                None,
            ),
        };
        let status = durable.as_ref().map(|(id, installed)| match installed {
            Ok(_) => DurableStatus::Durable(id.clone()),
            Err(reason) => DurableStatus::Unavailable(reason.clone()),
        });
        let durable = durable.and_then(|(id, installed)| Some((id, installed.ok()?)));
        let offsets = durable.as_ref().and_then(|(id, _)| {
            let table = OffsetTable::new(options.screen.clone()?);
            Some((id.clone(), table))
        });
        let (commands, command_rx) = mpsc::unbounded_channel();
        let retry_on_focus_or_wake = watch::Sender::new(false);
        let transfer = options.in_terminal_transfer.filter();
        if let Some(transfer) = &transfer {
            transfer.resize(size.cols);
        }
        let (active_connection, connection) =
            watch::channel(Some((0, Arc::downgrade(&connection))));
        let runner = Runner {
            connect: Box::new(move || Box::pin(connect())),
            progress,
            policy: options.reconnect,
            integration: options.shell_integration,
            charset: options.charset,
            post_login,
            login_commands,
            login: None,
            startup_directory,
            start_directory,
            shell_setup: options.shell,
            prompt_id: 0,
            size,
            sink: Box::new(sink),
            commands: command_rx,
            retry_on_focus_or_wake: retry_on_focus_or_wake.clone(),
            active_connection,
            idle_prompt: watch::Sender::new(None),
            generation: 0,
            shell_tx,
            shell_events,
            flow: options.flow,
            durable,
            raw: options.resume_from.unwrap_or(0),
            resume_integrated: options.resume_integrated,
            resume_check: options.resume_check,
            offsets: offsets.as_ref().map(|(_, table)| table.clone()),
            announce: None,
            replay_until: None,
            transfer,
            given_back: VecDeque::new(),
            tmux: TmuxView::new(),
            // A Durable Terminal attached to again still runs tmux.
            tmux_client: TmuxClient::new(
                options
                    .tmux_session
                    .filter(|_| !matches!(opening, Opening::Resumed { .. })),
            ),
            tmux_ask_session: false,
            tmux_deadline: None,
            login_shell: None,
            keepalive_interval: options.idle_keepalive.filter(|_| options.shell_integration),
            keepalive: None,
            broadcasting: false,
            browsing: false,
        };
        match shell {
            Some(shell) => {
                tokio::spawn(runner.run(shell, opening));
            }
            None => {
                let Opening::Ended(code) = opening else {
                    unreachable!("only an ended Durable Terminal opens without a shell")
                };
                let mut sink = runner.sink;
                tokio::spawn(async move { sink(TerminalEvent::Exit { code }) });
            }
        }
        Ok(Self {
            commands,
            durable: status,
            offsets,
            retry_on_focus_or_wake,
            connection,
            charset: options.charset,
            backspace: options.backspace,
            delete: options.delete,
        })
    }

    /// For a Terminal opened with [`RemoteTerminalOptions::durable`],
    /// whether it is a Durable Terminal.
    pub fn durable(&self) -> Option<&DurableStatus> {
        self.durable.as_ref()
    }

    /// For a Durable Terminal opened with [`RemoteTerminalOptions::screen`]:
    /// where a restarted app attaches to it after showing a screen saved at
    /// screen offset `screen`. `None` when no exact point is known (the
    /// screen is mid-startup or older than what the Terminal keeps).
    pub fn resume_at(&self, screen: u64) -> Option<DurableResume> {
        let (id, table) = self.offsets.as_ref()?;
        let (from, integrated) = table.raw_at(screen)?;
        Some(DurableResume {
            id: id.clone(),
            from,
            integrated,
        })
    }

    fn send(&self, command: Command) -> Result<()> {
        self.commands
            .send(command)
            .map_err(|_| TerminalError::Io("the remote Terminal has ended".into()))
    }
}

const MAX_PTY_LINE: usize = 4096;

fn startup_line(charset: TerminalCharset, command: &str) -> Vec<u8> {
    let mut line = charset.encode_input(command.as_bytes());
    line.push(b'\r');
    line
}

fn encode_shell_directory(cwd: &str) -> Option<(&'static str, String)> {
    if !cwd.starts_with('/') || cwd.contains('\0') {
        return None;
    }

    // Keep special bytes out of both PTY input and shell syntax.
    let mut encoded = String::with_capacity(cwd.len());
    for byte in cwd.bytes() {
        if byte.is_ascii_alphanumeric() || b"/._-".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "\\0{byte:03o}").expect("writing to a String succeeds");
        }
    }
    // Command substitution trims trailing newlines. A directory can be addressed via its ".".
    let format = if cwd.ends_with('\n') { "%b/." } else { "%b" };
    Some((format, shell_quote(&encoded)))
}

/// `cwd` as one fish word: special bytes as fish's `\XHH` byte escapes, so
/// they stay out of both PTY input and shell syntax.
fn fish_directory(cwd: &str) -> Option<String> {
    if !cwd.starts_with('/') || cwd.contains('\0') {
        return None;
    }
    let mut word = String::with_capacity(cwd.len());
    for byte in cwd.bytes() {
        if byte.is_ascii_alphanumeric() || b"/._-".contains(&byte) {
            word.push(char::from(byte));
        } else {
            write!(word, "\\X{byte:02X}").expect("writing to a String succeeds");
        }
    }
    Some(word)
}

/// Quotes text as exactly one fish word.
fn fish_quote(text: &str) -> String {
    format!("'{}'", text.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// Where a new shell changes to before it is handed to the user.
#[derive(Debug, Clone)]
enum StartupDirectory {
    /// The directory of the pane it was split from: changed to after the
    /// post-login command, which may have gone elsewhere.
    Split(String),
    /// The Host's start directory: changed to before the post-login
    /// commands, which then run there.
    Start(String),
}

/// The line that changes a new shell to its Host's start directory `path`
/// (absolute, `~` or `~/…`), then runs the first post-login command there.
fn start_directory_command(
    path: &str,
    post_login: Option<&str>,
    syntax: ShellSyntax,
) -> Option<String> {
    let cd = match syntax {
        ShellSyntax::Posix => format!(r"\cd -- {}", posix_directory(path, r"\printf")?),
        ShellSyntax::Fish => format!("cd -- {}", fish_home_directory(path)?),
    };
    Some(match (post_login, syntax) {
        (None, _) => format!(" {cd}"),
        (Some(login), ShellSyntax::Posix) => format!(" {cd}; eval {}", shell_quote(login)),
        (Some(login), ShellSyntax::Fish) => format!(" {cd}; eval {}", fish_quote(login)),
    })
}

fn split_startup_command(
    cwd: &str,
    post_login: Option<&str>,
    syntax: ShellSyntax,
) -> Option<String> {
    let cd = match syntax {
        // Escaping the command names bypasses aliases and lets zsh use its built-ins.
        ShellSyntax::Posix => format!(r"\cd -- {}", posix_directory(cwd, r"\printf")?),
        ShellSyntax::Fish => format!("cd -- {}", fish_home_directory(cwd)?),
    };
    Some(with_post_login(&cd, post_login, syntax))
}

/// `path` (absolute, `~` or `~/…`) as one POSIX shell word, its bytes
/// printed by `printf` (`\printf` or `\builtin printf`).
fn posix_directory(path: &str, printf: &str) -> Option<String> {
    let (home, path) = split_home(path)?;
    if path.is_empty() {
        return Some(r#""$HOME""#.into());
    }
    let (format, directory) = encode_shell_directory(path)?;
    let home = if home { "$HOME" } else { "" };
    Some(format!(r#""{home}$({printf} '{format}' {directory})""#))
}

/// `path` (absolute, `~` or `~/…`) as one fish word.
fn fish_home_directory(path: &str) -> Option<String> {
    let (home, path) = split_home(path)?;
    let home = if home { "$HOME" } else { "" };
    let path = if path.is_empty() {
        String::new()
    } else {
        fish_directory(path)?
    };
    Some(format!("{home}{path}"))
}

/// Whether `path` starts at the home directory, and the absolute rest.
fn split_home(path: &str) -> Option<(bool, &str)> {
    match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => Some((true, rest)),
        Some(_) => None,
        None => path.starts_with('/').then_some((false, path)),
    }
}

fn with_post_login(cd: &str, post_login: Option<&str>, syntax: ShellSyntax) -> String {
    match (post_login, syntax) {
        (None, _) => format!(" {cd}"),
        (Some(login), ShellSyntax::Posix) => {
            // Keep cd in the evaluated shell line so a foreground login command cannot read it as
            // input. Quote the login script as written and preserve its exit status.
            let after_login = shell_quote(&format!("{cd}; (exit "));
            format!("eval {}; eval {after_login}\"$?\"')'", shell_quote(login))
        }
        // fish reads the whole line first. `__sshastra_status` is the hook's;
        // the leading space keeps the line, which names it, out of history.
        (Some(login), ShellSyntax::Fish) => format!(
            " begin; eval {}; set -l rc $status; {cd}; __sshastra_status $rc; end",
            fish_quote(login)
        ),
    }
}

fn builtin_shell_cd(path: &str, syntax: ShellSyntax) -> Option<String> {
    if path.len() >= MAX_PTY_LINE {
        return None;
    }
    match syntax {
        // Use the shell's built-ins in case an alias or function overrides cd or printf.
        ShellSyntax::Posix => Some(format!(
            r"\builtin cd -- {}",
            posix_directory(path, r"\builtin printf")?
        )),
        ShellSyntax::Fish => Some(format!("builtin cd -- {}", fish_home_directory(path)?)),
    }
}

fn restore_directory_input(
    path: &str,
    post_login: Option<&str>,
    charset: TerminalCharset,
    syntax: ShellSyntax,
) -> Option<Vec<u8>> {
    let cd = builtin_shell_cd(path, syntax)?;
    let home = match syntax {
        ShellSyntax::Posix => r#"\builtin cd -- "$HOME""#,
        ShellSyntax::Fish => "builtin cd -- $HOME",
    };
    let cd = format!("{cd} >/dev/null 2>&1 || {home} >/dev/null 2>&1");
    let input = startup_line(charset, &with_post_login(&cd, post_login, syntax));
    (input.len() <= MAX_PTY_LINE).then_some(input)
}

fn follow_directory_input(path: &str, syntax: ShellSyntax) -> Option<Vec<u8>> {
    let cd = builtin_shell_cd(path, syntax)?;
    let input = format!(" {cd}\r").into_bytes();
    (input.len() <= MAX_PTY_LINE).then_some(input)
}

impl Terminal for RemoteTerminal {
    /// Input typed while disconnected is dropped.
    fn write(&mut self, data: &[u8]) -> Result<()> {
        // xterm sends a Backspace key as its own event, optionally with ESC
        // for Alt. Embedded DEL bytes in pasted text retain their value.
        let data: &[u8] = match (self.backspace, self.delete, data) {
            (TerminalBackspace::CtrlH, _, b"\x7f") => b"\x08",
            (TerminalBackspace::CtrlH, _, b"\x1b\x7f") => b"\x1b\x08",
            (_, TerminalDelete::Del, b"\x1b[3~") => b"\x7f",
            _ => data,
        };
        self.send(Command::Data(self.charset.encode_input(data)))
    }

    fn connection(&self) -> Option<(u64, Arc<Connection>)> {
        let connection = self.connection.borrow();
        let (generation, connection) = connection.as_ref()?;
        let connection = connection
            .upgrade()
            .filter(|connection| !connection.is_closed())?;
        Some((*generation, connection))
    }

    fn durable_resume_at(&self, screen: u64) -> Option<DurableResume> {
        self.resume_at(screen)
    }

    fn observe_idle_prompt(&self) -> BoxFuture<'static, Option<IdlePrompt>> {
        let (reply, observation) = oneshot::channel();
        let sent = self.send(Command::ObserveIdlePrompt(reply)).is_ok();
        Box::pin(async move {
            if !sent {
                return None;
            }
            observation.await.ok()
        })
    }

    fn write_for_connection(&mut self, generation: u64, data: &[u8]) -> Result<()> {
        self.send(Command::ConnectionData {
            generation,
            input: self.charset.encode_input(data),
        })
    }

    /// Typed in the shell's syntax; a path that cannot be typed is dropped.
    fn follow_file_directory(&mut self, prompt_id: u64, path: &str) -> Result<()> {
        self.send(Command::FollowDirectory {
            prompt_id,
            path: path.to_owned(),
        })
    }

    fn set_broadcasting(&mut self, on: bool) -> Result<()> {
        self.send(Command::Broadcasting(on))
    }

    fn set_browsing(&mut self, on: bool) -> Result<()> {
        self.send(Command::Browsing(on))
    }

    fn tmux_command(&mut self, command: &str) -> Result<oneshot::Receiver<TmuxReply>> {
        if command.contains(['\n', '\r']) {
            return Err(TerminalError::Io("a tmux command is one line".into()));
        }
        // An empty line detaches the tmux client.
        if command.trim().is_empty() {
            return Err(TerminalError::Io("a tmux command is not empty".into()));
        }
        let mut line = self.charset.encode_input(command.as_bytes());
        line.push(b'\n');
        let (reply, answer) = oneshot::channel();
        self.send(Command::Tmux(line, reply))?;
        Ok(answer)
    }

    fn tmux_history(&mut self, pane: PaneId) -> Result<oneshot::Receiver<TmuxReply>> {
        let (reply, answer) = oneshot::channel();
        self.send(Command::TmuxHistory(pane, reply))?;
        Ok(answer)
    }

    fn upload_at_prompt(&mut self, prompt_id: u64, paths: Vec<std::path::PathBuf>) -> Result<()> {
        let folders = paths.iter().any(|path| path.is_dir());
        self.send(Command::UploadAtPrompt {
            prompt_id,
            paths,
            folders,
        })
    }

    fn resize(&mut self, size: TerminalSize) -> Result<()> {
        self.send(Command::Resize(size))
    }

    fn close(&mut self) -> Result<()> {
        let _ = self.send(Command::Close);
        Ok(())
    }

    /// Tries once, right away, when automatic tries are over or still
    /// waiting; does nothing while connected.
    fn reconnect(&mut self) -> Result<()> {
        self.send(Command::Reconnect)
    }

    fn reconnect_disconnected(&mut self) {
        // Claim the idle retry once. A focus or wake during backoff or a connect
        // leaves no request queued for a later failure.
        self.retry_on_focus_or_wake.send_if_modified(std::mem::take);
    }
}

type Connect =
    Box<dyn Fn() -> super::BoxFuture<'static, Result<Arc<Connection>, ConnectError>> + Send + Sync>;
type ShellProgress = (Host, Arc<dyn Prompter>);
type Installed = Arc<durable::Installed>;

/// The shell a [`RemoteTerminal`] runs: on a session channel, or held by the
/// Durable Terminal helper.
enum Shell {
    Plain(RemoteShell),
    Durable(DurableShell),
}

impl Shell {
    fn write(&mut self, data: &[u8]) -> Result<()> {
        match self {
            Shell::Plain(shell) => shell.write(data),
            Shell::Durable(shell) => shell.write(data),
        }
    }

    fn resize(&mut self, size: TerminalSize) -> Result<()> {
        match self {
            Shell::Plain(shell) => shell.resize(size),
            Shell::Durable(shell) => shell.resize(size),
        }
    }

    /// Ends the shell; a Durable Terminal's too.
    fn close(&mut self) -> Result<()> {
        match self {
            Shell::Plain(shell) => shell.close(),
            Shell::Durable(shell) => shell.terminate(),
        }
    }

    /// The Terminal went away without closing: a Durable Terminal's shell
    /// keeps running on the Host.
    fn detach(&mut self) {
        match self {
            Shell::Plain(shell) => {
                let _ = shell.close();
            }
            Shell::Durable(shell) => shell.detach(),
        }
    }

    /// The environment variables the server refused for this shell, once.
    fn take_refused_environment(&mut self) -> Vec<String> {
        match self {
            Shell::Plain(shell) => std::mem::take(&mut shell.refused_environment),
            Shell::Durable(_) => Vec::new(),
        }
    }

    /// Why this shell's X11 programs cannot show their windows, once. Only
    /// a shell on a session channel asks for X11 forwarding.
    fn take_x11_problem(&mut self) -> Option<X11Problem> {
        match self {
            Shell::Plain(shell) => shell.x11_problem.take(),
            Shell::Durable(_) => None,
        }
    }

    fn reconnect_failure_reported(&self) -> Arc<AtomicBool> {
        Arc::clone(match self {
            Shell::Plain(shell) => &shell.reconnect_failure_reported,
            Shell::Durable(shell) => &shell.reconnect_failure_reported,
        })
    }
}

async fn with_progress<T>(
    progress: Option<&ShellProgress>,
    start: impl Future<Output = Result<T, ConnectError>>,
) -> Result<T, ConnectError> {
    let step = progress.map(|(host, prompter)| {
        HopProgress {
            host,
            jump_host: false,
            prompter: prompter.as_ref(),
        }
        .start(ConnectStage::Shell)
    });
    let shell = start.await;
    match step {
        Some(step) => step.finish(shell),
        None => shell,
    }
}

async fn start_shell(
    connection: &Arc<Connection>,
    size: TerminalSize,
    events: &mpsc::Sender<ShellEvent>,
    progress: Option<&ShellProgress>,
    setup: &ShellSetup,
) -> Result<Shell, ConnectError> {
    with_progress(
        progress,
        connection.start_shell(size, events.clone(), setup),
    )
    .await
    .map(Shell::Plain)
}

enum DurableStart {
    /// The Host cannot hold this Terminal; it runs as an ordinary one.
    Unavailable(DurableUnavailable),
    Connection(ConnectError),
}

/// How a Terminal's first shell came to be.
enum Opening {
    /// A new shell.
    Started,
    /// Attached to a running Durable Terminal (the app restarted): its
    /// output up to the helper's `next` offset is replayed.
    Resumed { next: u64 },
    /// The Durable Terminal to attach to has ended, with this exit code.
    Ended(Option<u32>),
}

/// Sets up the helper on the Host (once per Connection), then starts the
/// Durable Terminal `id` under it or, with `resume_from`, attaches to it
/// again. `None` as the shell means it has ended.
async fn open_durable(
    connection: &Arc<Connection>,
    id: &DurableId,
    resume_from: Option<u64>,
    size: TerminalSize,
    events: &mpsc::Sender<ShellEvent>,
    progress: Option<&ShellProgress>,
) -> std::result::Result<(Option<Shell>, Installed, Opening), DurableStart> {
    let installed = durable::prepare(connection)
        .await
        .map_err(DurableStart::Unavailable)?;
    let Some(from) = resume_from else {
        let started = with_progress(progress, async {
            Ok(
                DurableShell::start(Arc::clone(connection), &installed, id, size, events.clone())
                    .await,
            )
        })
        .await
        .map_err(DurableStart::Connection)?;
        let shell = started.map_err(DurableStart::Unavailable)?;
        return Ok((Some(Shell::Durable(shell)), installed, Opening::Started));
    };
    let durable = (id.clone(), installed);
    match attach_durable(connection, &durable, from, size, events, progress).await {
        Ok((shell, welcome)) => Ok((
            Some(shell),
            durable.1,
            Opening::Resumed { next: welcome.next },
        )),
        Err(ReconnectError::Ended(code)) => Ok((None, durable.1, Opening::Ended(code))),
        Err(ReconnectError::Shell(e) | ReconnectError::Connection(e)) => {
            Err(DurableStart::Connection(e))
        }
    }
}

/// Attaches again to the Durable Terminal `id`, from raw offset `from`.
async fn attach_durable(
    connection: &Arc<Connection>,
    (id, installed): &(DurableId, Installed),
    from: u64,
    size: TerminalSize,
    events: &mpsc::Sender<ShellEvent>,
    progress: Option<&ShellProgress>,
) -> std::result::Result<(Shell, Welcome), ReconnectError> {
    let attached = with_progress(progress, async {
        Ok(DurableShell::attach(
            Arc::clone(connection),
            installed,
            id,
            from,
            size,
            events.clone(),
        )
        .await)
    })
    .await
    .map_err(ReconnectError::Shell)?;
    match attached {
        Ok((shell, welcome)) => Ok((Shell::Durable(shell), welcome)),
        Err(AttachError::Ended(code)) => Err(ReconnectError::Ended(code)),
        Err(AttachError::Failed(reason)) => Err(ReconnectError::Shell(ConnectError::Protocol(
            reason.to_string(),
        ))),
    }
}

/// How long output must pause at what looks like a prompt (not after a
/// newline) before sending startup input.
const PROMPT_QUIET: Duration = Duration::from_millis(150);
/// The longest wait for that prompt before sending startup input. Without
/// one by then, the ShellIntegration hook is not typed in.
const PROMPT_WAIT: Duration = Duration::from_secs(5);
/// The longest the login shell probe ([`LoginShell::PROBE`]) may take.
const PROBE_LIMITS: ExecLimits =
    ExecLimits::within(Duration::from_secs(5)).with_output_limit(16 * 1024);
/// How long output is hidden waiting for the hook's ready marker.
const READY_TIMEOUT: Duration = Duration::from_secs(3);
/// How long tmux control mode may take to start after the line that
/// attaches to tmux again was typed.
const TMUX_RESUME_WAIT: Duration = Duration::from_secs(8);

/// Startup of one shell, including its optional ShellIntegration hook.
enum Startup {
    /// Waiting for the shell's first prompt.
    Waiting(Waiting),
    /// At the first prompt, waiting for the login shell probe's answer
    /// before typing the hook in.
    Probing(Waiting),
    /// The hook is typed in; output is hidden until its ready marker or this deadline.
    InstallingHook(Instant),
    /// Startup input has been sent, or none was configured.
    Ready,
}

struct Waiting {
    started: Instant,
    /// When output last arrived, if its last byte was not a newline.
    at_prompt: Option<Instant>,
    /// Whether the output so far left a full-screen program on.
    screen: ShellScreen,
}

impl Default for Waiting {
    fn default() -> Self {
        Self {
            started: Instant::now(),
            at_prompt: None,
            screen: ShellScreen::default(),
        }
    }
}

impl Waiting {
    fn saw(&mut self, output: &[u8]) {
        self.screen.feed(output);
        if let Some(&last) = output.last() {
            self.at_prompt = (last != b'\n').then(Instant::now);
        }
    }

    /// Whether output has paused at what looks like a prompt, rather than
    /// the wait running out.
    fn at_prompt(&self) -> bool {
        self.at_prompt
            .is_some_and(|at| at + PROMPT_QUIET <= Instant::now())
    }

    /// Whether to type the ShellIntegration hook into this shell, given what
    /// the login shell probe said (`None` while it has not answered).
    fn hook(&self, login_shell: Option<LoginShell>) -> Option<Hook> {
        let skip = |status| Some(Hook::Skip(status));
        if !self.at_prompt() {
            return skip(ShellIntegrationStatus::NoPrompt);
        }
        if self.screen.full_screen() {
            return skip(ShellIntegrationStatus::Multiplexer);
        }
        match login_shell? {
            LoginShell::Usable => Some(Hook::Type),
            LoginShell::Restricted => skip(ShellIntegrationStatus::Restricted),
            LoginShell::Unsupported => skip(ShellIntegrationStatus::Unsupported),
        }
    }
}

/// Whether a new shell gets the ShellIntegration hook.
enum Hook {
    Type,
    /// Nothing is typed in, for this reason.
    Skip(ShellIntegrationStatus),
}

/// Asks the login shell what it is ([`LoginShell::PROBE`]) on a Connection
/// of its own channel; stopped when dropped.
struct Probe(tokio::task::JoinHandle<LoginShell>);

impl Probe {
    fn start(connection: Arc<Connection>) -> Self {
        Self(tokio::spawn(async move {
            match connection.exec(LoginShell::PROBE, PROBE_LIMITS).await {
                Ok(output) => LoginShell::from_probe(&output.stdout),
                Err(e) => {
                    log::info!("login shell probe failed: {e}");
                    LoginShell::Unsupported
                }
            }
        }))
    }
}

impl Drop for Probe {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Startup {
    fn deadline(&self) -> Option<Instant> {
        match self {
            Startup::Waiting(w) => {
                let latest = w.started + PROMPT_WAIT;
                Some(
                    w.at_prompt
                        .map_or(latest, |at| (at + PROMPT_QUIET).min(latest)),
                )
            }
            Startup::Probing(_) => None,
            Startup::InstallingHook(until) => Some(*until),
            Startup::Ready => None,
        }
    }
}

/// Why waiting ended without a shell.
enum Stop {
    /// The user closed the Terminal.
    Closed,
    /// The Durable Terminal to attach to has ended, with this exit code.
    Ended(Option<u32>),
}

enum ReconnectError {
    Connection(ConnectError),
    Shell(ConnectError),
    /// The Durable Terminal ended while its Connection was away.
    Ended(Option<u32>),
}

/// Checks that input from the webview still targets the idle prompt it observed.
#[derive(Default)]
struct FollowPrompt {
    idle: Option<u64>,
    at_prompt: bool,
    queued_input: bool,
}

impl FollowPrompt {
    fn marker(&mut self, event: &ShellIntegrationEvent, startup_complete: bool) {
        if let ShellIntegrationEvent::PromptStart { prompt_id } = event {
            self.at_prompt = true;
            self.idle = (startup_complete && !self.queued_input).then_some(*prompt_id);
        } else {
            self.at_prompt = false;
            self.idle = None;
        }
    }

    fn input(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.idle = None;
        if !self.at_prompt {
            self.queued_input = true;
            return;
        }
        let submission = bytes
            .iter()
            .position(|&b| matches!(b, b'\r' | b'\n' | b'\x03'));
        self.queued_input = bytes != b"\x03"
            && (self.queued_input || submission.is_some_and(|index| index < bytes.len() - 1));
        self.at_prompt = submission.is_none();
    }

    fn take(&mut self, prompt_id: u64) -> bool {
        if self.idle != Some(prompt_id) {
            return false;
        }
        self.at_prompt = false;
        self.idle = None;
        true
    }
}

/// The task behind a [`RemoteTerminal`]: forwards its shell's events and
/// replaces the shell when the Connection drops.
struct Runner {
    connect: Connect,
    progress: Option<ShellProgress>,
    policy: ReconnectPolicy,
    /// Type the ShellIntegration hook into every new shell.
    integration: bool,
    charset: TerminalCharset,
    /// The post-login command typed with the startup line.
    post_login: Option<String>,
    /// The post-login commands typed after it, one by one.
    login_commands: Vec<LoginCommand>,
    /// Typing `login_commands` into the current shell.
    login: Option<LoginRun>,
    /// The directory the next new shell changes to, until typed.
    startup_directory: Option<StartupDirectory>,
    /// [`RemoteTerminalOptions::start_directory`], for shells after a
    /// reconnect that have no directory to restore.
    start_directory: Option<String>,
    /// `TERM` and environment variables for every new shell channel.
    shell_setup: ShellSetup,
    prompt_id: u64,
    size: TerminalSize,
    sink: Box<dyn FnMut(TerminalEvent) + Send>,
    commands: mpsc::UnboundedReceiver<Command>,
    retry_on_focus_or_wake: watch::Sender<bool>,
    active_connection: watch::Sender<Option<(u64, Weak<Connection>)>>,
    idle_prompt: watch::Sender<Option<u64>>,
    generation: u64,
    /// Every shell this Terminal runs reports here. A shell's last event is
    /// `Exit` or `Lost`, so events of an old shell never follow a new one's.
    shell_tx: mpsc::Sender<ShellEvent>,
    shell_events: mpsc::Receiver<ShellEvent>,
    /// While paused, shell events wait and the shell's reader stops.
    flow: OutputFlow,
    /// The Durable Terminal this Terminal's shells run under, if it is one.
    durable: Option<(DurableId, Installed)>,
    /// For a Durable Terminal: the helper's raw offset after the last output
    /// byte taken (or skipped as missing). A reattach asks for output from
    /// here.
    raw: u64,
    /// [`RemoteTerminalOptions::resume_integrated`].
    resume_integrated: Option<bool>,
    /// [`RemoteTerminalOptions::resume_check`].
    resume_check: Option<MarkerCheck>,
    /// Where a saved screen's output goes on: one point per shell event.
    offsets: Option<OffsetTable>,
    /// A new Durable Terminal still to announce ([`TerminalEvent::Durable`])
    /// once its startup is done.
    announce: Option<DurableId>,
    /// While output a restarted app attached to is replayed: the raw offset
    /// where the replay ends.
    replay_until: Option<u64>,
    /// The In-terminal transfer stage between Shell integration and the
    /// screen ([`RemoteTerminalOptions::in_terminal_transfer`]).
    transfer: Option<TransferFilter>,
    /// Raw output a ZMODEM transfer gave back (it ended without taking it),
    /// taken before any newer shell event. Its raw offsets are counted.
    given_back: VecDeque<Vec<u8>>,
    /// The tmux view stage, before the In-terminal transfer stage: in tmux
    /// view, output goes to tmux events instead of the screen.
    tmux: TmuxView,
    /// Who waits for the replies to the tmux commands sent, the session tmux
    /// view shows, pane history fetches and attaching to tmux again.
    tmux_client: TmuxClient,
    /// Ask which session tmux view shows, once the output in hand is taken.
    tmux_ask_session: bool,
    /// Until when control mode may take to start after the attach line.
    tmux_deadline: Option<Instant>,
    /// What the login shell probe found, kept for the shells after a
    /// reconnect; not kept when it found nothing usable.
    login_shell: Option<LoginShell>,
    /// [`RemoteTerminalOptions::idle_keepalive`].
    keepalive_interval: Option<Duration>,
    /// The current shell's idle keepalive, with Shell integration on.
    keepalive: Option<IdleKeepalive>,
    /// Broadcast types into this Terminal: no keepalive meanwhile.
    broadcasting: bool,
    /// Browse mode is on in the view: no keepalive meanwhile.
    browsing: bool,
}

/// How long the shell may take to answer an idle keepalive before what it
/// printed is shown after all.
const KEEPALIVE_REPLY_WAIT: Duration = Duration::from_secs(5);

impl Runner {
    async fn run(mut self, mut shell: Shell, opening: Opening) {
        let mut cwd = None;
        let mut fresh = true;
        let mut parsers = None;
        match opening {
            Opening::Started => {
                self.announce = self.durable.as_ref().map(|(id, _)| id.clone());
            }
            Opening::Resumed { next } => {
                fresh = false;
                let id = self.durable.as_ref().map(|(id, _)| id.clone());
                if let Some(id) = id {
                    (self.sink)(TerminalEvent::Durable {
                        id,
                        from: self.raw,
                        check: self.resume_check.clone(),
                    });
                }
                if !self.integration {
                    self.report_integration(ShellIntegrationStatus::Disabled);
                }
                let mut output = ShellOutput::new(self.charset, self.prompt_id);
                output.set_check(self.resume_check.clone());
                let mut decoder = OutputDecoder::new(self.charset);
                if self.integration {
                    match self.resume_integrated {
                        // Right after a saved screen, with the hook running.
                        Some(true) => output.assume_integrated(),
                        Some(false) => {}
                        // From the very start (a Durable Terminal found on
                        // the Host): its hidden startup stays hidden up to
                        // the ready marker, as when it started.
                        None if self.raw == 0 => output.hide_until_ready(),
                        None => output.expect_ready(),
                    }
                }
                self.record_offset(&output);
                (self.sink)(TerminalEvent::Replaying(true));
                self.replay_until = Some(next);
                self.end_replay_at_offset(&mut output, &mut decoder);
                parsers = Some((output, decoder));
            }
            Opening::Ended(_) => unreachable!("an ended Durable Terminal has no shell to run"),
        }
        loop {
            let (output, decoder) = parsers.get_or_insert_with(|| {
                (
                    ShellOutput::new(self.charset, self.prompt_id),
                    OutputDecoder::new(self.charset),
                )
            });
            let refused = shell.take_refused_environment();
            if !refused.is_empty() {
                (self.sink)(TerminalEvent::EnvironmentRefused { names: refused });
            }
            if let Some(problem) = shell.take_x11_problem() {
                (self.sink)(TerminalEvent::X11Unavailable(problem));
            }
            // Kept to read why it ended, if the server said.
            let connection = self.connection();
            let ended = self.serve(&mut shell, cwd, fresh, output, decoder).await;
            if self.replay_until.is_some() {
                self.reveal_replay(output, decoder);
            }
            self.end_replay();
            self.idle_prompt.send_replace(None);
            self.active_connection.send_replace(None);
            let Ok(last_cwd) = ended else {
                return;
            };
            cwd = last_cwd;
            // Without a directory to restore, a new shell starts where the first did.
            if cwd.is_none() && self.durable.is_none() && self.startup_directory.is_none() {
                self.startup_directory = self.start_directory.clone().map(StartupDirectory::Start);
            }
            log::warn!("remote Terminal Connection lost");
            let reported = shell.reconnect_failure_reported();
            drop(shell);
            let by_user = connection.as_ref().is_some_and(|c| c.ended_by_user());
            let parting = match connection {
                Some(connection) if !by_user => connection.server_parting(PARTING_WAIT).await,
                _ => None,
            };
            // A Durable Terminal's shell is still the same one, and its
            // output continues where it stopped.
            fresh = self.durable.is_none();
            if fresh {
                parsers = None;
            }
            shell = match self.recover(&reported, parting, by_user).await {
                Ok(shell) => {
                    if !fresh {
                        if let Some(transfer) = &mut self.transfer {
                            transfer.connection_resumed();
                        }
                    }
                    shell
                }
                Err(Stop::Closed) => return (self.sink)(TerminalEvent::Exit { code: None }),
                Err(Stop::Ended(code)) => {
                    if let Some((_, decoder)) = parsers.as_mut() {
                        let rest = decoder.decode(Vec::new(), true);
                        self.show(rest);
                    }
                    return (self.sink)(TerminalEvent::Exit { code });
                }
            };
            (self.sink)(TerminalEvent::Connection(if fresh {
                ConnectionState::Connected
            } else {
                ConnectionState::Resumed
            }));
        }
    }

    /// Ends a replay once the output up to its end was taken.
    fn end_replay_at_offset(&mut self, output: &mut ShellOutput, decoder: &mut OutputDecoder) {
        if self.replay_until.is_some_and(|until| self.raw >= until) {
            self.reveal_replay(output, decoder);
            self.end_replay();
        }
    }

    /// Shows replayed output held back for a ready marker it did not have
    /// (Shell integration was off or timed out when the shell started, or
    /// the helper no longer holds the startup).
    fn reveal_replay(&mut self, output: &mut ShellOutput, decoder: &mut OutputDecoder) {
        if output.is_hiding() {
            let held = output.reveal();
            self.show(decoder.decode(held, false));
        }
    }

    fn end_replay(&mut self) {
        if self.replay_until.take().is_some() {
            (self.sink)(TerminalEvent::Replaying(false));
        }
    }

    /// Announces a new Durable Terminal once its startup is done: a
    /// restarted app replays its output from raw offset `from`.
    /// `check` is its Shell integration hook's, if it has one.
    fn announce_durable(&mut self, from: u64, check: Option<MarkerCheck>) {
        if let Some(id) = self.announce.take() {
            (self.sink)(TerminalEvent::Durable { id, from, check });
        }
    }

    /// Runs `shell` until its Connection drops (`Ok` with its last reported
    /// directory) or it ends (`Err`,
    /// after sending `Exit`).
    /// `fresh` is false for a Durable Terminal's shell attached again: it
    /// already has its startup input and hook.
    async fn serve(
        &mut self,
        shell: &mut Shell,
        mut cwd: Option<String>,
        fresh: bool,
        output: &mut ShellOutput,
        decoder: &mut OutputDecoder,
    ) -> std::result::Result<Option<String>, ()> {
        let post_login_command = self.post_login.clone().filter(|_| fresh);
        self.login = None;
        // Attaching to tmux again takes the place of the directory.
        let resume_tmux = fresh && self.tmux_client.wants_resume();
        // Typed in the shell's syntax, known once the hook is ready.
        let restore = cwd.clone().filter(|path| {
            fresh
                && !resume_tmux
                && restore_directory_input(
                    path,
                    post_login_command.as_deref(),
                    self.charset,
                    ShellSyntax::Posix,
                )
                .is_some()
        });
        let post_login = post_login_command
            .as_deref()
            .map(|command| startup_line(self.charset, command));
        if !self.integration && fresh {
            self.report_integration(ShellIntegrationStatus::Disabled);
        }
        let mut startup = if fresh
            && (self.integration
                || post_login.is_some()
                || !self.login_commands.is_empty()
                || self.startup_directory.is_some()
                || resume_tmux)
        {
            Startup::Waiting(Waiting::default())
        } else {
            Startup::Ready
        };
        // Asked at once, while the shell starts, unless an earlier shell of
        // this Terminal (the same Host) already answered.
        let mut login_shell = self.login_shell;
        let mut probe =
            (self.integration && login_shell.is_none() && matches!(startup, Startup::Waiting(_)))
                .then(|| self.connection())
                .flatten()
                .map(Probe::start);
        // No Connection to ask on: the shell is ending anyway.
        if probe.is_none() && login_shell.is_none() {
            login_shell = Some(LoginShell::Unsupported);
        }
        // Where a new screen should start replaying a new Durable Terminal:
        // after its hidden startup, at the hook's ready marker.
        let mut replay_from = 0;
        if matches!(startup, Startup::Ready) {
            self.announce_durable(replay_from, None);
        }
        // User input waits until startup input has been sent.
        let mut typed = Vec::new();
        let mut integrated = false;
        let mut restoring = restore.is_some();
        let mut startup_command_pending = false;
        let mut follow_prompt = FollowPrompt::default();
        // The Connection's health, pushed as it changes; a shell starting on
        // a Connection that is already unwell says so at once.
        let health_of = self.connection();
        let mut health = health_of
            .as_ref()
            .map(|connection| connection.watch_health());
        let health_of = health_of.as_ref().map(Arc::downgrade);
        if let Some(state) = health.as_mut().map(|health| *health.borrow_and_update()) {
            if state != ConnectionHealth::Normal {
                (self.sink)(TerminalEvent::Health(state));
            }
        }
        let mut echo = EchoWait::default();
        // A Durable Terminal attached to again is idle as it was.
        if fresh || self.keepalive.is_none() {
            self.keepalive = self
                .keepalive_interval
                .map(|interval| IdleKeepalive::new(interval, std::time::Instant::now()));
        }
        let mut keepalive_reply: Option<Instant> = None;
        loop {
            let deadline = startup.deadline();
            let keepalive_at = self
                .keepalive
                .as_ref()
                .filter(|_| {
                    integrated
                        && matches!(startup, Startup::Ready)
                        && self.keepalive_may_type(output)
                })
                .and_then(|keepalive| keepalive.due(follow_prompt.idle.is_some()))
                .map(Instant::from_std);
            let probe_at = echo.probe_at();
            let paused = self.flow.is_paused()
                || self
                    .transfer
                    .as_ref()
                    .is_some_and(TransferFilter::is_backlogged);
            let transferring = self.transferring();
            let given_back = !self.given_back.is_empty();
            let login_at = self.login.as_ref().and_then(LoginRun::deadline);
            tokio::select! {
                // Shell events first: output that arrived before a close is shown.
                biased;
                event = next_shell_event(&mut self.given_back, &mut self.shell_events), if !paused => match event {
                    Some(ShellEvent::Output(bytes)) => {
                        echo.output();
                        self.keepalive_activity();
                        if let Startup::Waiting(waiting) | Startup::Probing(waiting) = &mut startup {
                            waiting.saw(&bytes);
                        }
                        let at = self.raw;
                        if self.durable.is_some() && !given_back {
                            self.raw += bytes.len() as u64;
                        }
                        // ZMODEM (`rz` / `sz`) takes raw bytes, before
                        // anything decodes them.
                        let bytes = match &mut self.transfer {
                            Some(transfer) => transfer.raw(
                                bytes,
                                self.replay_until.is_some(),
                                self.tmux.is_active(),
                            ),
                            None => bytes,
                        };
                        // Reports also come from `REPORT_CWD` typed in without the hook.
                        let shown = output.feed(&bytes);
                        if let Some(ready_at) = shown.ready_at {
                            replay_from = at.saturating_add_signed(ready_at as i64);
                        }
                        if !shown.output.is_empty() {
                            self.show(decoder.decode(shown.output, false));
                        }
                        let installing = matches!(startup, Startup::InstallingHook(_));
                        if installing {
                            startup_command_pending = self.startup_directory.is_some()
                                || restore.is_some()
                                || post_login.is_some()
                                || !typed.is_empty();
                        }
                        for event in shown.events {
                            if let TerminalEvent::ShellIntegration(marker) = &event {
                                match marker {
                                    ShellIntegrationEvent::Availability { status } => {
                                        integrated = *status == ShellIntegrationStatus::Available;
                                    }
                                    ShellIntegrationEvent::PromptStart { prompt_id } => {
                                        self.prompt_id = *prompt_id;
                                    }
                                    ShellIntegrationEvent::CommandStart { .. } => {
                                        startup_command_pending = false;
                                        self.tmux_client.command_started();
                                    }
                                    ShellIntegrationEvent::CommandEnd { .. } => {
                                        if matches!(startup, Startup::Ready) {
                                            restoring = false;
                                        }
                                        if let Some(event) = self.tmux_client.command_ended() {
                                            (self.sink)(TerminalEvent::Tmux(event));
                                        }
                                    }
                                }
                                follow_prompt.marker(marker, !startup_command_pending);
                                self.report_idle_prompt(follow_prompt.idle);
                            }
                            if let TerminalEvent::Cwd(path) = &event {
                                if integrated && !restoring {
                                    cwd = Some(path.clone());
                                }
                            }
                            (self.sink)(event);
                        }
                        if installing && !output.is_hiding() {
                            let syntax = output.syntax();
                            let restore = restore.as_deref().filter(|_| integrated).and_then(|path| {
                                restore_directory_input(
                                    path,
                                    post_login_command.as_deref(),
                                    self.charset,
                                    syntax,
                                )
                            });
                            self.finish_startup(
                                shell,
                                restore.as_deref().or(post_login.as_deref()),
                                std::mem::take(&mut typed),
                                integrated,
                                syntax,
                            );
                            startup = Startup::Ready;
                            let check = output.check().filter(|_| integrated).cloned();
                            self.announce_durable(replay_from, check);
                        }
                        if !output.is_keepalive_hiding() {
                            keepalive_reply = None;
                        }
                        self.end_replay_at_offset(output, decoder);
                        self.write_tmux(shell);
                        // Raw bytes a transfer took have no place on the
                        // screen: no point maps into them.
                        if matches!(startup, Startup::Ready)
                            && !self.transferring()
                            && !self.tmux.is_active()
                        {
                            self.record_offset(output);
                        }
                    }
                    Some(ShellEvent::Missing(missing)) => {
                        // What was cut off mid-character stays cut off.
                        self.show(decoder.decode(Vec::new(), true));
                        self.raw += missing;
                        (self.sink)(TerminalEvent::OutputGap { missing });
                        self.end_replay_at_offset(output, decoder);
                        if matches!(startup, Startup::Ready) {
                            self.record_offset(output);
                        }
                    }
                    Some(ShellEvent::Exit { code }) => {
                        self.show_raw_held(output, decoder);
                        let kept = output.end_keepalive();
                        self.show(decoder.decode(kept, false));
                        self.show(decoder.decode(output.reveal(), true));
                        self.show_held();
                        (self.sink)(TerminalEvent::Exit { code });
                        return Err(());
                    }
                    Some(ShellEvent::Lost) => {
                        // A Durable Terminal's output goes on where it stopped.
                        let same_shell = self.durable.is_some();
                        if !same_shell {
                            self.show_raw_held(output, decoder);
                            self.show(decoder.decode(Vec::new(), true));
                            self.show_held();
                        }
                        if let Some(transfer) = &mut self.transfer {
                            transfer.connection_lost(same_shell);
                        }
                        let left = self.tmux.connection_lost(same_shell);
                        for event in self.tmux_client.connection_lost(left) {
                            (self.sink)(TerminalEvent::Tmux(event));
                        }
                        self.tmux_ask_session = false;
                        self.tmux_deadline = None;
                        return Ok(cwd);
                    }
                    // Unreachable: `shell_tx` keeps the channel open.
                    None => return Err(()),
                },
                () = self.flow.ready(), if paused && self.flow.is_paused() => {}
                action = next_transfer_action(&mut self.transfer), if transferring || paused => {
                    match action {
                        Some(TransferStep::Shell(input)) => {
                            let _ = shell.write(&input);
                        }
                        Some(TransferStep::Screen(text)) => {
                            (self.sink)(TerminalEvent::Output(text));
                        }
                        Some(TransferStep::Finish { screen, input, output, raw }) => {
                            if !screen.is_empty() {
                                (self.sink)(TerminalEvent::Output(screen));
                            }
                            if let Some(input) = input {
                                let _ = shell.write(&input);
                            }
                            // Output the transfer never took as protocol.
                            if !output.is_empty() {
                                if raw {
                                    self.given_back.push_back(output);
                                } else {
                                    self.show_screen(output);
                                }
                            }
                        }
                        // The transfer took the output it was behind on.
                        None => {}
                    }
                }
                answer = async { (&mut probe.as_mut().expect("probing").0).await }, if probe.is_some() => {
                    probe = None;
                    login_shell = Some(answer.unwrap_or(LoginShell::Unsupported));
                    // A failed probe may do better on the next Connection.
                    self.login_shell = login_shell.filter(|&shell| shell != LoginShell::Unsupported);
                    if let Startup::Probing(waiting) = &startup {
                        let hook = waiting.hook(login_shell).expect("the probe answered");
                        startup = self.start_hook(hook, shell, output, post_login.as_deref(), &mut typed, replay_from);
                    }
                },
                () = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    startup = match std::mem::replace(&mut startup, Startup::Ready) {
                        Startup::Waiting(waiting) if self.integration => match waiting.hook(login_shell) {
                            Some(hook) => self.start_hook(hook, shell, output, post_login.as_deref(), &mut typed, replay_from),
                            None => Startup::Probing(waiting),
                        },
                        startup => {
                            if matches!(startup, Startup::InstallingHook(_)) {
                                // The shell never printed the marker: show what it
                                // did. It is not known what reads what is typed.
                                self.show(decoder.decode(output.reveal(), false));
                                self.report_integration(ShellIntegrationStatus::TimedOut);
                                self.startup_directory = None;
                            }
                            self.finish_startup(
                                shell,
                                post_login.as_deref(),
                                std::mem::take(&mut typed),
                                false,
                                ShellSyntax::Posix,
                            );
                            self.announce_durable(replay_from, None);
                            Startup::Ready
                        }
                    };
                },
                changed = async { health.as_mut().expect("watching").changed().await }, if health.is_some() => match changed {
                    Ok(()) => {
                        let state = *health.as_mut().expect("watching").borrow_and_update();
                        (self.sink)(TerminalEvent::Health(state));
                    }
                    // The Connection is gone; the shell reports it.
                    Err(_) => health = None,
                },
                () = tokio::time::sleep_until(probe_at.unwrap_or_else(Instant::now)), if probe_at.is_some() => {
                    echo.probed();
                    if let Some(connection) = health_of.as_ref().and_then(Weak::upgrade) {
                        connection.probe_early();
                    }
                },
                () = tokio::time::sleep_until(login_at.unwrap_or_else(Instant::now)), if login_at.is_some() => {
                    self.type_login_commands(shell);
                },
                () = tokio::time::sleep_until(keepalive_at.unwrap_or_else(Instant::now)), if keepalive_at.is_some() => {
                    let now = Instant::now();
                    if shell.write(b"\r").is_ok() {
                        output.hide_keepalive();
                        keepalive_reply = Some(now + KEEPALIVE_REPLY_WAIT);
                    }
                    if let Some(keepalive) = &mut self.keepalive {
                        keepalive.sent(now.into_std());
                    }
                },
                () = tokio::time::sleep_until(keepalive_reply.unwrap_or_else(Instant::now)), if keepalive_reply.is_some() => {
                    // The shell printed no prompt: show what it did.
                    keepalive_reply = None;
                    let held = output.end_keepalive();
                    self.show(decoder.decode(held, false));
                },
                () = tokio::time::sleep_until(self.tmux_deadline.unwrap_or_else(Instant::now)), if self.tmux_deadline.is_some() => {
                    self.tmux_deadline = None;
                    if let Some(event) = self.tmux_client.resume_timed_out() {
                        (self.sink)(TerminalEvent::Tmux(event));
                    }
                },
                command = self.commands.recv() => match command.unwrap_or(Command::Detach) {
                    // Failures mean the shell is ending; its last event follows.
                    Command::Data(bytes) if self.transferring() => {
                        if let Some(transfer) = &mut self.transfer {
                            transfer.keys(&bytes);
                        }
                    }
                    // Nothing else may type into a transfer.
                    Command::ConnectionData { .. }
                    | Command::FollowDirectory { .. }
                    | Command::UploadAtPrompt { .. }
                        if self.transferring() => {}
                    // In tmux view the shell is the tmux client reading
                    // commands: only tmux commands go to it. So it is while
                    // it may become one, attaching to tmux again.
                    Command::Data(_)
                    | Command::ConnectionData { .. }
                    | Command::FollowDirectory { .. }
                    | Command::UploadAtPrompt { .. }
                        if self.tmux.is_active() || self.tmux_client.is_resuming() => {}
                    Command::Tmux(line, reply) => {
                        if self.tmux.is_active() && shell.write(&line).is_ok() {
                            self.tmux_client.sent(reply);
                        }
                    }
                    Command::TmuxHistory(pane, reply) => {
                        let lines = self
                            .tmux
                            .is_active()
                            .then(|| self.tmux_client.fetch_history(pane, reply))
                            .flatten();
                        if let Some(lines) = lines {
                            // One write: tmux runs them with no pane read in between.
                            let _ = shell.write(&self.tmux_lines(&lines));
                        }
                    }
                    Command::Data(bytes) => {
                        echo.input(Instant::now());
                        self.keepalive_activity();
                        follow_prompt.input(&bytes);
                        self.report_idle_prompt(follow_prompt.idle);
                        if matches!(startup, Startup::Ready) {
                            let _ = shell.write(&bytes);
                        } else {
                            typed.extend_from_slice(&bytes);
                        }
                    }
                    Command::ConnectionData { generation, input } => {
                        if self.generation == generation {
                            echo.input(Instant::now());
                            self.keepalive_activity();
                            follow_prompt.input(&input);
                            self.report_idle_prompt(follow_prompt.idle);
                            if matches!(startup, Startup::Ready) {
                                let _ = shell.write(&input);
                            } else {
                                typed.extend_from_slice(&input);
                            }
                        }
                    }
                    Command::FollowDirectory { prompt_id, path } => {
                        // Bind the request to this exact prompt and never buffer it during startup or recovery.
                        let input = follow_directory_input(&path, output.syntax())
                            .filter(|_| matches!(startup, Startup::Ready));
                        if let Some(input) = input.filter(|_| follow_prompt.take(prompt_id)) {
                            self.report_idle_prompt(follow_prompt.idle);
                            let _ = shell.write(&input);
                        }
                    }
                    Command::UploadAtPrompt { prompt_id, paths, folders } => {
                        let typed = matches!(startup, Startup::Ready)
                            && follow_prompt.idle == Some(prompt_id);
                        let command = self
                            .transfer
                            .as_mut()
                            .filter(|_| typed)
                            .and_then(|transfer| transfer.queue_upload(paths, folders));
                        if let Some(command) = command {
                            follow_prompt.take(prompt_id);
                            self.report_idle_prompt(follow_prompt.idle);
                            let _ = shell.write(command);
                        }
                    }
                    Command::Broadcasting(on) => self.set_broadcasting(on),
                    Command::Browsing(on) => self.browsing = on,
                    Command::ObserveIdlePrompt(reply) => {
                        let _ = reply.send(self.idle_prompt.subscribe());
                    }
                    Command::Resize(size) => {
                        self.size = size;
                        if let Some(transfer) = &self.transfer {
                            transfer.resize(size.cols);
                        }
                        let _ = shell.resize(size);
                    }
                    Command::Reconnect => {}
                    Command::Close => {
                        let _ = shell.close();
                        (self.sink)(TerminalEvent::Exit { code: None });
                        return Err(());
                    }
                    Command::Detach => {
                        shell.detach();
                        (self.sink)(TerminalEvent::Exit { code: None });
                        return Err(());
                    }
                },
            }
        }
    }

    /// Notes that the screen so far came from the raw output before
    /// `self.raw`, unless output is held back: for the hook's ready marker,
    /// or the start of a marker (a restart going on from there would show
    /// the rest of it, check value and all, as text).
    fn record_offset(&self, output: &ShellOutput) {
        if let Some(table) = &self.offsets {
            if !output.is_hiding() && !output.is_holding_back() && !output.is_keepalive_hiding() {
                table.record(self.raw, output.is_integrated());
            }
        }
    }

    fn report_idle_prompt(&self, prompt: Option<u64>) {
        self.idle_prompt.send_if_modified(|current| {
            let changed = *current != prompt;
            *current = prompt;
            changed
        });
    }

    /// Types the startup input, then the line that attaches to tmux again
    /// if tmux view should come back, else what the user typed meanwhile.
    /// `integrated`: Shell integration runs in the shell, whose `syntax`
    /// the split directory is typed in.
    fn finish_startup(
        &mut self,
        shell: &mut Shell,
        input: Option<&[u8]>,
        typed: Vec<u8>,
        integrated: bool,
        syntax: ShellSyntax,
    ) {
        let mut alone = true;
        let split = self.startup_directory.as_ref().and_then(|directory| {
            let post_login = self.post_login.as_deref();
            let command = match directory {
                StartupDirectory::Split(cwd) => split_startup_command(cwd, post_login, syntax),
                StartupDirectory::Start(path) => start_directory_command(path, post_login, syntax),
            }?;
            Some(startup_line(self.charset, &command))
        });
        if let Some(line) = split.as_deref().or(input) {
            alone = false;
            if shell.write(line).is_ok() {
                self.startup_directory = None;
            }
        }
        // Only the attach line typed: Shell integration tells when it ends.
        match self.tmux_client.start_resume(integrated && alone) {
            Some(ResumeStart::Type(line)) => {
                // What was typed meanwhile could reach tmux as commands.
                let _ = shell.write(&startup_line(self.charset, &format!(" {line}")));
                self.tmux_deadline = Some(Instant::now() + TMUX_RESUME_WAIT);
                return;
            }
            Some(ResumeStart::Failed(event)) => (self.sink)(TerminalEvent::Tmux(event)),
            None => {}
        }
        // Not into a shell attaching to tmux again (above): it would reach tmux.
        self.login = LoginRun::start(self.login_commands.clone(), Instant::now());
        if !typed.is_empty() {
            let _ = shell.write(&typed);
        }
    }

    /// tmux command lines as one write.
    fn tmux_lines(&self, lines: &[String]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for line in lines {
            bytes.extend(self.charset.encode_input(line.as_bytes()));
            bytes.push(b'\n');
        }
        bytes
    }

    /// Writes the tmux commands of the client's own.
    fn write_tmux(&mut self, shell: &mut Shell) {
        if std::mem::take(&mut self.tmux_ask_session)
            && self.tmux.is_active()
            && shell
                .write(&self.tmux_lines(&[TmuxSession::QUERY.into()]))
                .is_ok()
        {
            // Paired once written: a reply is for what was written before it.
            self.tmux_client.asked_session();
        }
        if !self.tmux_client.is_resuming() {
            self.tmux_deadline = None;
        }
    }

    /// Passes output through the tmux view stage, then screen output
    /// through the In-terminal transfer stage, to the sink.
    fn show(&mut self, output: Vec<u8>) {
        if output.is_empty() {
            return;
        }
        for piece in self.tmux.feed(output) {
            match piece {
                Piece::Screen(bytes) => self.show_screen(bytes),
                Piece::Tmux(event) => {
                    // A line held as a possible trigger ended there.
                    if event == TmuxEvent::Entered {
                        self.show_transfer_held();
                    }
                    // Replies to commands sent before a restart are replayed too.
                    let can_ask = self.replay_until.is_none();
                    let handled = self.tmux_client.event(event, can_ask);
                    self.tmux_ask_session |= handled.ask_session;
                    for event in handled.events {
                        (self.sink)(TerminalEvent::Tmux(event));
                    }
                }
            }
        }
    }

    fn show_screen(&mut self, output: Vec<u8>) {
        let replaying = self.replay_until.is_some();
        let output = match &mut self.transfer {
            Some(transfer) => transfer.output(output, replaying),
            None => output,
        };
        if !output.is_empty() {
            if let Some(login) = &mut self.login {
                login.output(&output);
            }
            if let Some(keepalive) = &mut self.keepalive {
                keepalive.screen(&output);
            }
            (self.sink)(TerminalEvent::Output(output));
        }
    }

    /// Types the post-login commands that are due. A shell that went into
    /// tmux view or an In-terminal transfer gets none of the rest.
    fn type_login_commands(&mut self, shell: &mut Shell) {
        let now = Instant::now();
        while let Some(step) = self.login.as_mut().and_then(|login| login.step(now)) {
            match step {
                LoginStep::Type(_)
                    if self.transferring()
                        || self.tmux.is_active()
                        || self.tmux_client.is_resuming() =>
                {
                    log::info!("post-login commands stopped: the shell is busy");
                    self.login = None;
                }
                LoginStep::Type(command) => {
                    let _ = shell.write(&startup_line(self.charset, &command));
                }
                LoginStep::TimedOut { wait_for } => {
                    (self.sink)(TerminalEvent::LoginCommandsStopped { wait_for });
                }
            }
        }
        if self.login.as_ref().is_some_and(LoginRun::is_done) {
            self.login = None;
        }
    }

    /// The shell's output stopped: show what the stages held back as a
    /// possible start of tmux control mode or trigger line.
    fn show_held(&mut self) {
        let held = self.tmux.take_held();
        if !held.is_empty() {
            self.show_screen(held);
        }
        self.show_transfer_held();
    }

    /// The shell's output stopped: what the ZMODEM stage held back as a
    /// possible header goes the usual way.
    fn show_raw_held(&mut self, output: &mut ShellOutput, decoder: &mut OutputDecoder) {
        let held = self
            .transfer
            .as_mut()
            .map(TransferFilter::take_raw_held)
            .unwrap_or_default();
        if !held.is_empty() {
            let shown = output.feed(&held);
            self.show(decoder.decode(shown.output, false));
        }
    }

    fn show_transfer_held(&mut self) {
        if let Some(held) = self.transfer.as_mut().map(TransferFilter::take_held) {
            if !held.is_empty() {
                (self.sink)(TerminalEvent::Output(held));
            }
        }
    }

    fn set_broadcasting(&mut self, on: bool) {
        self.broadcasting = on;
        if let Some(transfer) = &mut self.transfer {
            transfer.set_broadcasting(on);
        }
    }

    fn keepalive_activity(&mut self) {
        if let Some(keepalive) = &mut self.keepalive {
            keepalive.activity(std::time::Instant::now());
        }
    }

    /// Nothing else owns the shell or its output now, so an idle
    /// keepalive may be typed (when [`IdleKeepalive`] finds it due).
    fn keepalive_may_type(&self, output: &ShellOutput) -> bool {
        self.login.is_none()
            && !self.transferring()
            && !self.tmux.is_active()
            && !self.tmux_client.is_resuming()
            && !self.broadcasting
            && !self.browsing
            && self.replay_until.is_none()
            && self.given_back.is_empty()
            && !self.flow.is_paused()
            && !output.is_hiding()
            && !output.is_holding_back()
            && !output.is_keepalive_hiding()
    }

    fn transferring(&self) -> bool {
        self.transfer
            .as_ref()
            .is_some_and(TransferFilter::is_active)
    }

    /// Types the ShellIntegration hook into a new shell at its first
    /// prompt, or, when it should not get one, says why and ends its
    /// startup without typing anything the user did not ask for: the
    /// post-login command and what the user typed meanwhile still go.
    fn start_hook(
        &mut self,
        hook: Hook,
        shell: &mut Shell,
        output: &mut ShellOutput,
        post_login: Option<&[u8]>,
        typed: &mut Vec<u8>,
        replay_from: u64,
    ) -> Startup {
        match hook {
            Hook::Type => {
                let _ = shell.write(output.install_hook().as_bytes());
                Startup::InstallingHook(Instant::now() + READY_TIMEOUT)
            }
            Hook::Skip(status) => {
                log::info!("Shell integration not typed in: {status:?}");
                self.report_integration(status);
                self.startup_directory = None;
                self.finish_startup(
                    shell,
                    post_login,
                    std::mem::take(typed),
                    false,
                    ShellSyntax::Posix,
                );
                self.announce_durable(replay_from, None);
                Startup::Ready
            }
        }
    }

    /// The Connection the current shell runs on.
    fn connection(&self) -> Option<Arc<Connection>> {
        let connection = self.active_connection.borrow();
        connection.as_ref()?.1.upgrade()
    }

    fn report_integration(&mut self, status: ShellIntegrationStatus) {
        (self.sink)(TerminalEvent::ShellIntegration(
            ShellIntegrationEvent::Availability { status },
        ));
    }

    /// A new shell on a new Connection: automatic tries with growing,
    /// jittered delays, then single tries on request. A Connection the
    /// server ended on purpose (`parting`) or the user ended (`by_user`)
    /// gets only the tries on request.
    async fn recover(
        &mut self,
        reported: &AtomicBool,
        parting: Option<ServerParting>,
        by_user: bool,
    ) -> std::result::Result<Shell, Stop> {
        // A try the user asked for (or a focus or wake) goes at once.
        let on_request = ReconnectPolicy {
            attempts: 1,
            first_delay: Duration::ZERO,
        };
        let mut policy = self.policy;
        if let Some(parting) = parting.filter(ServerParting::on_purpose) {
            log::info!(
                "remote Terminal not reconnecting: the server ended the Connection code={}",
                parting.code
            );
            self.report(ConnectionState::Disconnected {
                reason: parting.message,
                kind: Some("serverClosed"),
                report_reconnect_failure: false,
            });
            self.wait_for_reconnect(false).await?;
            policy = on_request;
        } else if by_user {
            log::info!("remote Terminal not reconnecting: the user disconnected");
            self.report(ConnectionState::Disconnected {
                reason: String::new(),
                kind: Some("userDisconnected"),
                report_reconnect_failure: false,
            });
            self.wait_for_reconnect(false).await?;
            policy = on_request;
        }
        loop {
            let attempts = policy.attempts;
            let mut failure = None;
            for attempt in 1..=attempts {
                log::info!("remote Terminal reconnect attempt={attempt} maxAttempts={attempts}");
                self.report(ConnectionState::Reconnecting { attempt, attempts });
                self.wait(policy.delay(attempt, jitter())).await?;
                match self.try_connect().await? {
                    Ok(shell) => {
                        log::info!("remote Terminal reconnect result=success");
                        return Ok(shell);
                    }
                    Err(failure_kind) => {
                        let (e, connection_failed) = match failure_kind {
                            ReconnectError::Connection(e) => (e, true),
                            ReconnectError::Shell(e) => (e, false),
                            ReconnectError::Ended(code) => return Err(Stop::Ended(code)),
                        };
                        log::warn!("remote Terminal reconnect result={}", e.log_kind());
                        let retry = is_transient(&e);
                        failure = Some((e, connection_failed));
                        if !retry {
                            break;
                        }
                    }
                }
            }
            let (reason, kind, connection_failed, eligible) = failure.map_or_else(
                || (String::new(), None, false, false),
                |(e, connection_failed)| {
                    let kind =
                        matches!(e, ConnectError::SshLinkTargetChanged).then(|| e.log_kind());
                    (e.to_string(), kind, connection_failed, is_transient(&e))
                },
            );
            let report_reconnect_failure =
                connection_failed && !reported.swap(true, Ordering::Relaxed);
            self.retry_on_focus_or_wake.send_replace(eligible);
            self.report(ConnectionState::Disconnected {
                reason,
                kind,
                report_reconnect_failure,
            });
            self.wait_for_reconnect(eligible).await?;
            self.retry_on_focus_or_wake.send_replace(false);
            policy = on_request;
        }
    }

    fn report(&mut self, state: ConnectionState) {
        (self.sink)(TerminalEvent::Connection(state));
    }

    /// Handles a command while there is no shell. `true` means try now.
    fn idle(&mut self, command: Option<Command>) -> std::result::Result<bool, Stop> {
        match command.unwrap_or(Command::Close) {
            Command::Close | Command::Detach => Err(Stop::Closed),
            Command::Reconnect => Ok(true),
            Command::Resize(size) => {
                self.size = size;
                Ok(false)
            }
            Command::Broadcasting(on) => {
                self.set_broadcasting(on);
                Ok(false)
            }
            Command::Browsing(on) => {
                self.browsing = on;
                Ok(false)
            }
            Command::Data(_)
            | Command::Tmux(..)
            | Command::TmuxHistory(..)
            | Command::ConnectionData { .. }
            | Command::FollowDirectory { .. }
            | Command::UploadAtPrompt { .. }
            | Command::ObserveIdlePrompt(_) => Ok(false),
        }
    }

    /// Waits `delay`, or less if the user asks to reconnect now.
    async fn wait(&mut self, delay: Duration) -> std::result::Result<(), Stop> {
        let sleep = tokio::time::sleep(delay);
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                () = &mut sleep => return Ok(()),
                command = self.commands.recv() => if self.idle(command)? {
                    return Ok(());
                },
            }
        }
    }

    async fn wait_for_reconnect(&mut self, eligible: bool) -> std::result::Result<(), Stop> {
        let mut retry = self.retry_on_focus_or_wake.subscribe();
        loop {
            tokio::select! {
                biased;
                command = self.commands.recv() => if self.idle(command)? {
                    return Ok(());
                },
                _ = retry.wait_for(|allowed| !allowed), if eligible => return Ok(()),
            }
        }
    }

    /// One connect and shell start, which the user can cut short by closing.
    async fn try_connect(&mut self) -> std::result::Result<Result<Shell, ReconnectError>, Stop> {
        let connecting = (self.connect)();
        tokio::pin!(connecting);
        let connection = loop {
            tokio::select! {
                result = &mut connecting => match result {
                    Ok(connection) => break connection,
                    Err(e) => return Ok(Err(ReconnectError::Connection(e))),
                },
                command = self.commands.recv() => {
                    self.idle(command)?;
                }
            }
        };
        // The size may have changed while connecting.
        let shell = match &self.durable {
            Some(durable) => attach_durable(
                &connection,
                durable,
                self.raw,
                self.size,
                &self.shell_tx,
                self.progress.as_ref(),
            )
            .await
            .map(|(shell, _)| shell),
            None => start_shell(
                &connection,
                self.size,
                &self.shell_tx,
                self.progress.as_ref(),
                &self.shell_setup,
            )
            .await
            .map_err(ReconnectError::Shell),
        };
        if shell.is_ok() {
            self.generation += 1;
            self.active_connection
                .send_replace(Some((self.generation, Arc::downgrade(&connection))));
        }
        Ok(shell)
    }
}

/// Raw output given back by a transfer first, then the shell's next event.
async fn next_shell_event(
    given_back: &mut VecDeque<Vec<u8>>,
    events: &mut mpsc::Receiver<ShellEvent>,
) -> Option<ShellEvent> {
    match given_back.pop_front() {
        Some(bytes) => Some(ShellEvent::Output(bytes)),
        None => events.recv().await,
    }
}

async fn next_transfer_action(transfer: &mut Option<TransferFilter>) -> Option<TransferStep> {
    match transfer {
        Some(transfer) => transfer.next().await,
        None => std::future::pending().await,
    }
}

/// Whether trying again may help: network trouble, not a refusal by the
/// server or the user.
fn is_transient(error: &ConnectError) -> bool {
    match error {
        ConnectError::Unreachable(_) | ConnectError::TimedOut | ConnectError::Protocol(_) => true,
        ConnectError::Proxy(super::ProxyError::Unreachable | super::ProxyError::TimedOut) => true,
        // A lost knock or a network hiccup: the next try knocks again.
        ConnectError::PortKnockFailed { .. } | ConnectError::PortKnockClosed { .. } => true,
        ConnectError::JumpHost { source, .. } => is_transient(source),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn a_reconnect_knocks_again_after_a_port_knocking_failure() {
        for error in [
            ConnectError::PortKnockFailed {
                reason: "port 7001: network is unreachable".into(),
            },
            ConnectError::PortKnockClosed {
                reason: "eof".into(),
            },
        ] {
            assert!(is_transient(&error), "{error:?}");
        }
        assert!(!is_transient(&ConnectError::AuthenticationFailed));
    }

    #[test]
    fn reconnect_delays_double_from_the_first_with_a_quarter_either_way() {
        let policy = ReconnectPolicy::default();
        // Middle of the spread: exactly 1 s, 2 s, 4 s.
        assert_eq!(policy.delay(1, 0.5), ms(1000));
        assert_eq!(policy.delay(2, 0.5), ms(2000));
        assert_eq!(policy.delay(3, 0.5), ms(4000));
        // The ends of the spread.
        assert_eq!(policy.delay(1, 0.0), ms(750));
        assert_eq!(policy.delay(2, 0.0), ms(1500));
        assert_eq!(policy.delay(3, 1.0), ms(5000));
    }

    #[test]
    fn reconnect_delays_stay_sane_at_the_edges() {
        let policy = ReconnectPolicy {
            attempts: 100,
            first_delay: Duration::from_secs(1),
        };
        // Out-of-range randomness is clamped.
        assert_eq!(policy.delay(1, -3.0), ms(750));
        assert_eq!(policy.delay(1, 7.0), ms(1250));
        assert_eq!(policy.delay(1, f64::NAN), ms(1000));
        // Doubling stops at the ceiling instead of overflowing.
        assert_eq!(policy.delay(100, 0.5), MAX_RECONNECT_DELAY);
        // A zero first delay retries at once.
        let now = ReconnectPolicy {
            attempts: 3,
            first_delay: Duration::ZERO,
        };
        assert_eq!(now.delay(3, 0.9), Duration::ZERO);
    }

    #[test]
    fn fish_gets_directories_as_byte_escapes_in_one_word() {
        assert_eq!(
            fish_directory("/tmp/a b/日'\n").as_deref(),
            Some(r"/tmp/a\X20b/\XE6\X97\XA5\X27\X0A")
        );
        assert_eq!(fish_directory("relative"), None);
        assert_eq!(
            follow_directory_input("/srv/my-files", ShellSyntax::Fish).as_deref(),
            Some(b" builtin cd -- /srv/my-files\r".as_slice())
        );
    }

    #[test]
    fn fish_restores_after_the_post_login_command_and_keeps_its_status() {
        let input = restore_directory_input(
            "/srv",
            Some(r"echo 'it\'s'"),
            TerminalCharset::Utf8,
            ShellSyntax::Fish,
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(input).unwrap(),
            r" begin; eval 'echo \'it\\\'s\''; set -l rc $status; builtin cd -- /srv >/dev/null 2>&1 || builtin cd -- $HOME >/dev/null 2>&1; __sshastra_status $rc; end"
                .to_owned()
                + "\r"
        );
        assert_eq!(
            split_startup_command("/srv", None, ShellSyntax::Fish).as_deref(),
            Some(" cd -- /srv")
        );
    }

    #[test]
    fn the_start_directory_comes_before_the_post_login_command() {
        assert_eq!(
            start_directory_command("/srv/a b", None, ShellSyntax::Posix).as_deref(),
            Some(r#" \cd -- "$(\printf '%b' '/srv/a\0040b')""#)
        );
        assert_eq!(
            start_directory_command("~/work", Some("ls -l"), ShellSyntax::Posix).as_deref(),
            Some(r#" \cd -- "$HOME$(\printf '%b' '/work')"; eval 'ls -l'"#)
        );
        assert_eq!(
            start_directory_command("~", None, ShellSyntax::Posix).as_deref(),
            Some(r#" \cd -- "$HOME""#)
        );
        assert_eq!(
            start_directory_command("~/a b", Some("ls"), ShellSyntax::Fish).as_deref(),
            Some(r" cd -- $HOME/a\X20b; eval 'ls'")
        );
        assert_eq!(
            start_directory_command("~user", None, ShellSyntax::Posix),
            None
        );
        assert_eq!(
            start_directory_command("work", None, ShellSyntax::Fish),
            None
        );
    }

    #[test]
    fn a_home_directory_is_restored_through_the_shells_builtins() {
        assert_eq!(
            builtin_shell_cd("~/x", ShellSyntax::Posix).as_deref(),
            Some(r#"\builtin cd -- "$HOME$(\builtin printf '%b' '/x')""#)
        );
        assert_eq!(
            builtin_shell_cd("/x", ShellSyntax::Posix).as_deref(),
            Some(r#"\builtin cd -- "$(\builtin printf '%b' '/x')""#)
        );
    }
}
