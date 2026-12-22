//! Terminals: one interactive shell, local (a [`LocalPty`]) or remote (an
//! `ssh::RemoteTerminal`, a shell channel over a Connection). Both implement [`Terminal`], so the
//! IPC layer and the UI treat them the same way.

mod command_history;
mod encoding;
mod flow;
mod idle_keepalive;
pub(crate) mod in_terminal_transfer;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod local_cwd;
mod local_pty;
mod local_shells;
mod log_name;
mod log_retention;
mod log_text;
mod login_commands;
mod output;
mod output_buffer;
mod output_time;
mod recording;
mod registry;
mod screen_snapshots;
mod shell_integration;
pub mod tmux;

pub use command_history::{CommandHistory, HistoryEntry};
pub(crate) use encoding::OutputDecoder;
pub use encoding::{TerminalBackspace, TerminalCharset, TerminalDelete};
pub use flow::OutputFlow;
pub use idle_keepalive::{IdleKeepalive, KeepaliveHold};
pub use in_terminal_transfer::{
    upload_available as in_terminal_upload_available, DownloadAnswer, InTerminalTransfer,
    InTerminalTransferSettings, LocalEnd, TransferFailure, TransferText,
};
pub(crate) use in_terminal_transfer::{Step as TransferStep, TransferFilter};
pub use local_pty::{LocalPty, ShellCommand};
pub use local_shells::{local_shell_command, local_shells, local_wsl_paths, LocalShell};
pub use log_name::{log_file_name, LogNameContext, DEFAULT_LOG_NAME_TEMPLATE, LOG_NAME_VARIABLES};
pub use log_retention::{LogRetention, TerminalLogs};
pub use log_text::TerminalLogText;
pub(crate) use login_commands::{
    normalize as normalize_login_commands, split as split_login_commands, LoginRun, LoginStep,
};
pub use login_commands::{
    LoginCommand, LOGIN_WAIT_TIMEOUT, MAX_LOGIN_COMMANDS, MAX_LOGIN_DELAY_MS,
};
pub use output::{LogOptions, OutputKind, OutputStatus, TerminalOutput};
pub use output_buffer::{OutputBuffer, OutputSince};
pub use output_time::OutputClock;
pub use registry::{SavedTerminalMetadata, TerminalId, TerminalRegistry};
pub use screen_snapshots::{ScreenSnapshot, ScreenSnapshots};
pub use shell_integration::{
    injection, CwdParser, LoginShell, MarkerCheck, ShellOutput, ShellScreen, ShellSyntax, Shown,
    REPORT_CWD,
};

use serde::{Deserialize, Serialize};

/// The `terminal` section of the settings file, as the core reads it (the UI
/// keeps its other terminal preferences there too).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TerminalSettings {
    /// Type the ShellIntegration hook into new remote shells.
    pub shell_integration: bool,
    /// Keep command lines reported by Shell integration for saved Hosts.
    pub command_history: bool,
    /// Forget a Command history line after this many days unused (at least one).
    pub command_history_days: u32,
    /// Write Terminal logs automatically for newly opened Terminals.
    pub auto_log: bool,
    /// Where to save Terminal logs and Recordings. None uses the app directory.
    pub log_directory: Option<std::path::PathBuf>,
    /// The log file name template ([`log_file_name`]); blank uses the default.
    pub log_name_template: String,
    /// Start every log line with its time.
    pub log_timestamps: bool,
    /// Remove logs last written more than this many days ago; 0 keeps them.
    pub log_retention_days: u32,
    /// Remove the oldest logs while all together are larger than this many
    /// MiB; 0 means no limit.
    #[serde(rename = "logRetentionMiB")]
    pub log_retention_mib: u32,
}

impl Default for TerminalSettings {
    fn default() -> Self {
        Self {
            shell_integration: true,
            command_history: false,
            command_history_days: 365,
            auto_log: false,
            log_directory: None,
            log_name_template: DEFAULT_LOG_NAME_TEMPLATE.into(),
            log_timestamps: false,
            log_retention_days: 0,
            log_retention_mib: 0,
        }
    }
}

impl TerminalSettings {
    /// The settings file section this is read from.
    pub const SECTION: &'static str = "terminal";

    /// The log file name template, the default when blank.
    pub fn log_name_template(&self) -> &str {
        match self.log_name_template.trim() {
            "" => DEFAULT_LOG_NAME_TEMPLATE,
            _ => &self.log_name_template,
        }
    }

    /// How long Terminal logs are kept.
    pub fn log_retention(&self) -> LogRetention {
        LogRetention {
            days: self.log_retention_days,
            max_total_bytes: u64::from(self.log_retention_mib) * 1024 * 1024,
        }
    }
}

/// Terminal grid size in character cells.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalSize {
    pub cols: u16,
    pub rows: u16,
}

/// What a Terminal pushes out. Output events arrive in order, and `Exit` is
/// always the last event: no output follows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalEvent {
    /// Screen bytes, with legacy remote text transcoded to UTF-8. Chunks may
    /// split UTF-8 sequences and escape codes.
    Output(Vec<u8>),
    /// A remote Terminal's Connection dropped, is being reopened, or is back
    /// (with a new shell, or attached to the same Durable Terminal). Local
    /// terminals never send it.
    Connection(ConnectionState),
    /// How the remote Terminal's live Connection answers (`ssh::health`):
    /// sent when it changes, and when a shell starts on a Connection that is
    /// not normal. Only meaningful while the Connection is up.
    Health(crate::ssh::ConnectionHealth),
    /// `missing` bytes of a Durable Terminal's output were overwritten on the
    /// Host before the app received them (ADR 0004). The screen marks the
    /// place; the output before and after it is complete.
    OutputGap { missing: u64 },
    /// This Terminal's shell is the Durable Terminal `id`. A restarted app
    /// attaches to it again from the helper's raw offset `from`, where the
    /// output worth showing on a new screen starts (after the hidden
    /// Shell integration startup). `check` is the check value of the
    /// Shell integration hook in it, to read its markers with after that
    /// restart (`RemoteTerminalOptions::resume_check`).
    Durable {
        id: crate::ssh::durable::DurableId,
        from: u64,
        check: Option<MarkerCheck>,
    },
    /// `true` before output a restarted app replays from a Durable Terminal,
    /// `false` once it is all sent: the screen shows it without side effects
    /// (notifications, Triggers), as a restored screen.
    Replaying(bool),
    /// The shell's current directory, read from the local process on macOS/Linux
    /// or reported by the remote shell (Shell integration or OSC 7).
    Cwd(String),
    /// Prompt or command state from an interactive shell with Shell integration.
    ShellIntegration(ShellIntegrationEvent),
    /// The Terminal entered or left tmux view, or tmux said something in it
    /// ([`tmux`]). Remote Terminals only.
    Tmux(tmux::TmuxEvent),
    /// A post-login command waited for `wait_for` in vain
    /// ([`LOGIN_WAIT_TIMEOUT`]): it and the commands after it were not
    /// typed. Remote Terminals only.
    LoginCommandsStopped { wait_for: String },
    /// The server refused these of the Host's environment variables for the
    /// new shell (OpenSSH's `AcceptEnv`), by name. Sent before the shell's
    /// first output; remote Terminals only.
    EnvironmentRefused { names: Vec<String> },
    /// The Host has X11 forwarding on, but graphical programs in the new
    /// shell cannot show their windows. Sent before the shell's first
    /// output; remote Terminals only.
    X11Unavailable(crate::ssh::X11Problem),
    /// The shell ended. `code` is `None` when it was not available.
    Exit { code: Option<u32> },
}

/// Shell integration status for the current shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ShellIntegrationStatus {
    Available,
    Disabled,
    /// The shell is not one the hook supports. When the login shell itself
    /// is not a shell the app can identify, nothing was typed into it.
    Unsupported,
    /// The login shell is a restricted shell: nothing was typed into it.
    Restricted,
    /// The shell runs inside tmux, screen or another full-screen program:
    /// nothing was typed into it.
    Multiplexer,
    /// The shell showed no prompt in time: nothing was typed into it.
    NoPrompt,
    /// The hook was typed in, but the shell never said it was ready.
    TimedOut,
}

/// The ordered Shell integration events sent over the Terminal Channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ShellIntegrationEvent {
    Availability {
        status: ShellIntegrationStatus,
    },
    PromptStart {
        /// Identifies one prompt in this Terminal, even across reconnections.
        prompt_id: u64,
    },
    /// The command line can be unavailable when the shell omits it from history.
    /// `trusted`: the marker carried this shell's check value
    /// (`shell_integration::MarkerCheck`), so the hook, not output imitating
    /// it, reported the command line.
    CommandStart {
        command_line: Option<String>,
        trusted: bool,
    },
    CommandEnd {
        exit_code: u8,
    },
}

/// Where a remote Terminal stands after its Connection dropped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ConnectionState {
    /// Back, running a new shell (the old one's processes are gone).
    Connected,
    /// Back, attached to the same Durable Terminal: the shell and its
    /// programs kept running, and the output in between follows.
    Resumed,
    /// Disconnected; try `attempt` of `attempts` is waiting or under way.
    Reconnecting { attempt: u32, attempts: u32 },
    /// Disconnected, with the automatic attempts exhausted or stopped.
    /// `reason` is the last failure.
    Disconnected {
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        kind: Option<&'static str>,
        /// True once per lost Connection when the transport itself fails to reconnect.
        report_reconnect_failure: bool,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum TerminalError {
    #[error("failed to start the shell: {0}")]
    Spawn(String),
    #[error("terminal I/O failed: {0}")]
    Io(String),
    #[error("Terminal log I/O failed: {0}")]
    Log(#[from] std::io::Error),
    #[error("Recording I/O failed: {0}")]
    Recording(std::io::Error),
    #[error("no such terminal: {0}")]
    NotFound(TerminalId),
    #[error("the Terminal has sent {end} output bytes, not {offset}")]
    OffsetAhead { offset: u64, end: u64 },
}

pub type Result<T, E = TerminalError> = std::result::Result<T, E>;

/// The current positively identified idle prompt, if available.
pub type IdlePrompt = tokio::sync::watch::Receiver<Option<u64>>;

/// The input side of a Terminal. Output is delivered through the event sink
/// given when the Terminal was started.
pub trait Terminal: Send {
    /// Sends keystrokes / pasted bytes to the shell.
    fn write(&mut self, data: &[u8]) -> Result<()>;
    /// The running remote shell's transport and generation, if any.
    fn connection(&self) -> Option<(u64, std::sync::Arc<crate::ssh::Connection>)> {
        None
    }
    /// For a Durable Terminal: where a restarted app attaches to it after
    /// showing a screen saved at screen offset `screen`.
    fn durable_resume_at(&self, _screen: u64) -> Option<crate::ssh::durable::DurableResume> {
        None
    }
    /// Observes the idle prompt after previously queued Terminal input.
    fn observe_idle_prompt(&self) -> crate::ssh::BoxFuture<'static, Option<IdlePrompt>> {
        Box::pin(async { None })
    }
    /// Sends input only to the captured generation of a remote shell.
    fn write_for_connection(&mut self, _generation: u64, _data: &[u8]) -> Result<()> {
        Err(TerminalError::Io("the remote shell has changed".into()))
    }
    /// Follows a File panel only while the observed remote prompt is still idle.
    fn follow_file_directory(&mut self, _prompt_id: u64, _path: &str) -> Result<()> {
        Ok(())
    }
    /// Broadcast types into this Terminal (`true`) or no longer does: no
    /// In-terminal transfer starts while it does.
    fn set_broadcasting(&mut self, _on: bool) -> Result<()> {
        Ok(())
    }
    /// Browse mode is on in the Terminal's view (`true`) or off: no idle
    /// keepalive is typed while it is on.
    fn set_browsing(&mut self, _on: bool) -> Result<()> {
        Ok(())
    }
    /// Uploads dropped `paths` with an In-terminal transfer: types the
    /// upload command at the observed idle prompt, if it is still idle,
    /// and the transfer it starts sends these paths without asking.
    fn upload_at_prompt(&mut self, _prompt_id: u64, _paths: Vec<std::path::PathBuf>) -> Result<()> {
        Err(TerminalError::Io(
            "In-terminal transfers need a remote Terminal".into(),
        ))
    }
    /// In tmux view, sends one tmux command (a line of the control mode
    /// protocol, without its newline). The receiver gets its reply (also
    /// sent as a [`tmux::ControlEvent::Reply`]); it is dropped unanswered
    /// when the Terminal is not in tmux view or leaves it first.
    fn tmux_command(
        &mut self,
        _command: &str,
    ) -> Result<tokio::sync::oneshot::Receiver<tmux::TmuxReply>> {
        Err(TerminalError::Io(
            "tmux view needs a remote Terminal".into(),
        ))
    }
    /// In tmux view, fetches a tmux pane's history: it arrives as a
    /// [`tmux::TmuxEvent::History`], before the pane's output that follows
    /// it, and the receiver gets an `ok` reply once it was sent.
    fn tmux_history(
        &mut self,
        _pane: tmux::PaneId,
    ) -> Result<tokio::sync::oneshot::Receiver<tmux::TmuxReply>> {
        Err(TerminalError::Io(
            "tmux view needs a remote Terminal".into(),
        ))
    }
    /// Tells the shell the grid size changed so programs (vim, htop) reflow.
    fn resize(&mut self, size: TerminalSize) -> Result<()>;
    /// Ends the shell. An `Exit` event still follows.
    fn close(&mut self) -> Result<()>;
    /// Tries the Connection again now, if it is down. Nothing to do for
    /// Terminals without one.
    fn reconnect(&mut self) -> Result<()> {
        Ok(())
    }
    /// Requests one extra attempt on focus or wake, if the Connection is idle after
    /// a transient failure.
    fn reconnect_disconnected(&mut self) {}
}
