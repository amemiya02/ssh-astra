//! Terminal commands. Output streams over a single `Channel` per Terminal so
//! ordering is preserved:
//! - output chunks are sent as raw bytes (an `ArrayBuffer` in JS, no JSON),
//! - a remote Terminal's Connection changes are JSON
//!   `{ "connection": { "state": "reconnecting", "attempt": 1, "attempts": 3 } }`
//!   (also `"connected"`, `"resumed"` for the same Durable Terminal,
//!   `"disconnected"` with a `reason`),
//! - a Durable Terminal's output the Host dropped before the app received it
//!   is JSON `{ "outputGap": bytes }`, its identity
//!   `{ "durable": { "id": "<16 hex>", "from": rawOffset } }` (the pane saves
//!   it to attach again after a restart), and output replayed after a
//!   restart sits between `{ "replaying": true }` and `{ "replaying": false }`,
//! - the shell's directory is JSON `{ "cwd": "/abs/path" }`, read from the
//!   local process on macOS/Linux or reported by the remote shell,
//! - a missing Local terminal shell is JSON `{ "localShellFallback": true }`,
//! - post-login commands that stopped waiting for a text are JSON
//!   `{ "loginCommandsStopped": "<the text>" }`,
//! - Shell integration markers and availability are JSON
//!   `{ "shellIntegration": { "type": "promptStart", "promptId": 1 } }` (or the matching event),
//! - Terminal log status is JSON `{ "terminalLog": { "state": "active" } }`,
//! - Recording status is JSON `{ "recording": { "state": "active" } }`,
//! - an In-terminal transfer asking for a download folder is JSON
//!   `{ "inTerminalTransfer": { "requestId": 1, "question": "downloadDirectory" } }`,
//!   answered with `terminal_transfer_answer` (`commands::in_terminal_transfer`;
//!   `"acceptDownload"` with `terminal_transfer_accept`), and withdrawn with
//!   `{ "inTerminalTransferWithdrawn": 1 }`,
//! - a Terminal in tmux view says so with JSON `{ "tmux": { "type": "entered" } }`,
//!   passes on what tmux notifies as `{ "tmux": { "type": "notification",
//!   "notification": { "type": "layoutChange", ... } } }`, sends a tmux pane's
//!   output as `{ "tmuxOutput": { "pane": 3, "data": "<base64>" } }` (counted
//!   and acknowledged like screen output), a pane's fetched history
//!   (`terminal_tmux_history`) as `{ "tmuxHistory": { "pane": 3, "data":
//!   "<base64>" } }` (counted the same way), the session it shows as `{ "tmux":
//!   { "type": "session", "session": { "socket", "server", "session", "created" } } }`
//!   (the pane saves it to attach again after a restart), and ends with
//!   `{ "tmux": { "type": "left", "reason": "exited" | "connectionLost" } }`;
//!   a new shell that could not attach to that session again says
//!   `{ "tmux": { "type": "notResumed" } }`; a command's reply is the result of
//!   `terminal_tmux_command`,
//! - an output chunk may follow JSON `{ "outputTime": epochMs }`, its arrival
//!   time, for the time column (`OutputClock`: the first chunk, then at most
//!   one every 100 ms; the chunks after it arrived no earlier),
//! - the final message is JSON `{ "exitCode": number | null }`.
//!
//! The renderer acknowledges output bytes once xterm has written them
//! (`terminal_output_ack`). Too many unacknowledged bytes pause reading the
//! shell (`OutputFlow`); Terminal logs and Recordings are written before that.
//!
//! Local terminals and remote Terminals share every command after `open`.

use std::{path::PathBuf, sync::Arc};

use serde::Serialize;
use sshastra_core::agent::DirectoryRead;
use sshastra_core::files::{FsError, SftpFs};
use sshastra_core::hosts::HostId;
use sshastra_core::ssh::durable::DurableId;
use sshastra_core::ssh::{
    ConnectError, QuickConnectTarget, RemoteTerminal, RemoteTerminalOptions, X11Problem,
};
use sshastra_core::terminal::tmux::{
    ControlEvent, Notification, PaneId, TmuxAction, TmuxEvent, TmuxLeft, TmuxReply, TmuxSession,
};
use sshastra_core::terminal::{
    local_shell_command, local_shells, local_wsl_paths, ConnectionState, InTerminalTransfer,
    LocalPty, LocalShell, LogOptions, MarkerCheck, OutputBuffer, OutputClock, OutputKind,
    OutputStatus, SavedTerminalMetadata, ShellCommand, ShellIntegrationEvent, TerminalError,
    TerminalEvent, TerminalId, TerminalLogs, TerminalOutput, TerminalRegistry, TerminalSettings,
    TerminalSize, REPORT_CWD,
};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Manager, State, Webview, WebviewWindow};

use super::agent::PendingScreens;
use super::command_history;
use super::connections::{detect_os_on_current_connection, HostRoute};
use super::in_terminal_transfer::TerminalTransferEnd;
use super::settings::SettingsState;
use crate::commands::durable::DurableSupportState;
use crate::error::CommandResult;
use crate::prompts::{ChannelPrompter, PromptAnswer, PromptEndpoint, PromptRequest};
use crate::terminal_handoff::{TerminalDelivery, TerminalRoute};
use crate::windows;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExitMessage {
    exit_code: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputTimeMessage {
    output_time: u64,
}

#[derive(Serialize)]
struct CwdMessage {
    cwd: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalShellFallbackMessage {
    local_shell_fallback: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellIntegrationMessage {
    shell_integration: ShellIntegrationEvent,
}

/// A Terminal entering or leaving tmux view, or a notification from tmux
/// in it.
#[derive(Serialize)]
struct TmuxMessage {
    tmux: TmuxViewMessage,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum TmuxViewMessage {
    Entered,
    Notification { notification: Notification },
    Left(TmuxLeft),
    Session { session: TmuxSession },
    NotResumed,
}

/// What a tmux pane printed, base64.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TmuxOutputMessage {
    tmux_output: TmuxPaneOutput,
}

/// A tmux pane's fetched history, base64.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TmuxHistoryMessage {
    tmux_history: TmuxPaneOutput,
}

#[derive(Serialize)]
struct TmuxPaneOutput {
    pane: PaneId,
    data: String,
}

fn tmux_pane_output(pane: PaneId, data: &[u8]) -> TmuxPaneOutput {
    use base64::Engine as _;
    TmuxPaneOutput {
        pane,
        data: base64::engine::general_purpose::STANDARD.encode(data),
    }
}

fn tmux_output_message(pane: PaneId, data: &[u8]) -> TmuxOutputMessage {
    TmuxOutputMessage {
        tmux_output: tmux_pane_output(pane, data),
    }
}

fn tmux_history_message(pane: PaneId, data: &[u8]) -> TmuxHistoryMessage {
    TmuxHistoryMessage {
        tmux_history: tmux_pane_output(pane, data),
    }
}

/// Where Terminal logs and Recordings go, and the list of logs the app
/// wrote, which retention cleans up.
pub struct TerminalOutputDirectory {
    /// Used when the user chose no directory.
    pub default: PathBuf,
    pub logs: Arc<TerminalLogs>,
}

impl TerminalOutputDirectory {
    fn resolve(&self, settings: &TerminalSettings) -> PathBuf {
        settings
            .log_directory
            .clone()
            .unwrap_or_else(|| self.default.clone())
    }

    fn log_options(&self, settings: &TerminalSettings) -> LogOptions {
        LogOptions {
            name_template: settings.log_name_template().to_owned(),
            timestamps: settings.log_timestamps,
            logs: Some(Arc::clone(&self.logs)),
            retention: settings.log_retention(),
            ..LogOptions::new(self.resolve(settings))
        }
    }
}

fn terminal_settings(settings: &SettingsState) -> TerminalSettings {
    settings
        .with(|store| Ok(store.section(TerminalSettings::SECTION)))
        .unwrap_or_default()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum OutputMessage {
    TerminalLog(OutputStatus),
    Recording(OutputStatus),
}

/// The route to the Terminal's Window and the output sideband, sharing one
/// [`OutputBuffer`] so a tab move can replay output by offset.
fn terminal_output(
    host: &str,
    address: Option<&str>,
    size: TerminalSize,
    auto_log: Option<LogOptions>,
    delivery: TerminalDelivery,
) -> (Arc<TerminalRoute>, Arc<TerminalOutput>) {
    let buffer = OutputBuffer::new();
    let route = TerminalRoute::new(delivery, buffer.clone());
    let notify = route.clone();
    let mut output = TerminalOutput::new(host, size, auto_log, move |kind, status| {
        let message = match kind {
            OutputKind::Log => OutputMessage::TerminalLog(status),
            OutputKind::Recording => OutputMessage::Recording(status),
        };
        send_routed_json(&notify, &message);
    })
    .with_buffer(buffer);
    if let Some(address) = address {
        output = output.with_address(address);
    }
    (route, Arc::new(output))
}

#[derive(Serialize)]
struct ConnectionMessage {
    connection: ConnectionState,
}

#[derive(Serialize)]
struct HealthMessage {
    health: sshastra_core::ssh::ConnectionHealth,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum DurableMessage {
    OutputGap(u64),
    Durable(DurableAttach),
    Replaying(bool),
}

/// A Durable Terminal to attach to again: its id and the helper's raw
/// offset to replay from (`TerminalEvent::Durable`).
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableAttach {
    id: DurableId,
    from: u64,
    /// Set when `from` ends a saved screen: whether Shell integration was on
    /// in the shell there (`RemoteTerminalOptions::resume_integrated`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    integrated: Option<bool>,
    /// The check value of the Shell integration hook in its shell
    /// (`RemoteTerminalOptions::resume_check`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    check: Option<MarkerCheck>,
}

fn send_json(channel: &Channel<InvokeResponseBody>, message: &impl Serialize) {
    if let Ok(json) = serde_json::to_string(message) {
        let _ = channel.send(InvokeResponseBody::Json(json));
    }
}

fn send_routed_json(route: &TerminalRoute, message: &impl Serialize) {
    if let Ok(json) = serde_json::to_string(message) {
        route.send(InvokeResponseBody::Json(json));
    }
}

/// Forwards a Terminal's events to its current Window in the wire format above.
fn channel_sink(route: Arc<TerminalRoute>) -> impl FnMut(TerminalEvent) + Send {
    let mut clock = OutputClock::default();
    move |event| {
        if matches!(
            event,
            TerminalEvent::Connection(_) | TerminalEvent::Exit { .. }
        ) {
            route.connection_event(&event);
        }
        match event {
            TerminalEvent::Output(bytes) => {
                let stamp = (!bytes.is_empty())
                    .then(|| clock.stamp(OutputClock::now_ms()))
                    .flatten();
                if let Some(output_time) = stamp {
                    send_routed_json(&route, &OutputTimeMessage { output_time });
                }
                route.send(InvokeResponseBody::Raw(bytes));
            }
            TerminalEvent::Connection(connection) => {
                send_routed_json(&route, &ConnectionMessage { connection });
            }
            TerminalEvent::Health(health) => send_routed_json(&route, &HealthMessage { health }),
            TerminalEvent::Cwd(cwd) => send_routed_json(&route, &CwdMessage { cwd }),
            TerminalEvent::ShellIntegration(shell_integration) => {
                send_routed_json(&route, &ShellIntegrationMessage { shell_integration });
            }
            TerminalEvent::OutputGap { missing } => {
                send_routed_json(&route, &DurableMessage::OutputGap(missing));
            }
            TerminalEvent::Durable { id, from, check } => {
                send_routed_json(
                    &route,
                    &DurableMessage::Durable(DurableAttach {
                        id,
                        from,
                        integrated: None,
                        check,
                    }),
                );
            }
            TerminalEvent::Replaying(replaying) => {
                send_routed_json(&route, &DurableMessage::Replaying(replaying));
            }
            TerminalEvent::Tmux(TmuxEvent::Entered) => {
                send_routed_json(
                    &route,
                    &TmuxMessage {
                        tmux: TmuxViewMessage::Entered,
                    },
                );
            }
            TerminalEvent::Tmux(TmuxEvent::Left(left)) => {
                send_routed_json(
                    &route,
                    &TmuxMessage {
                        tmux: TmuxViewMessage::Left(left),
                    },
                );
            }
            TerminalEvent::Tmux(TmuxEvent::Control(ControlEvent::Notification(notification))) => {
                send_routed_json(
                    &route,
                    &TmuxMessage {
                        tmux: TmuxViewMessage::Notification { notification },
                    },
                );
            }
            TerminalEvent::Tmux(TmuxEvent::Control(ControlEvent::Output { pane, data })) => {
                send_routed_json(&route, &tmux_output_message(pane, &data));
            }
            TerminalEvent::Tmux(TmuxEvent::History { pane, data }) => {
                send_routed_json(&route, &tmux_history_message(pane, &data));
            }
            TerminalEvent::Tmux(TmuxEvent::Session(session)) => {
                send_routed_json(
                    &route,
                    &TmuxMessage {
                        tmux: TmuxViewMessage::Session { session },
                    },
                );
            }
            TerminalEvent::Tmux(TmuxEvent::NotResumed) => {
                send_routed_json(
                    &route,
                    &TmuxMessage {
                        tmux: TmuxViewMessage::NotResumed,
                    },
                );
            }
            // A reply is the result of `terminal_tmux_command`; `%exit` comes
            // as leaving tmux view.
            TerminalEvent::Tmux(TmuxEvent::Control(
                ControlEvent::Reply { .. } | ControlEvent::Exit { .. },
            )) => {}
            TerminalEvent::LoginCommandsStopped { wait_for } => {
                send_routed_json(
                    &route,
                    &LoginCommandsStoppedMessage {
                        login_commands_stopped: wait_for,
                    },
                );
            }
            TerminalEvent::EnvironmentRefused { names } => {
                send_routed_json(
                    &route,
                    &EnvironmentRefusedMessage {
                        environment_refused: names,
                    },
                );
            }
            TerminalEvent::X11Unavailable(problem) => {
                send_routed_json(
                    &route,
                    &X11UnavailableMessage {
                        x11_unavailable: problem,
                    },
                );
            }
            TerminalEvent::Exit { code } => {
                send_routed_json(&route, &ExitMessage { exit_code: code });
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvironmentRefusedMessage {
    environment_refused: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct X11UnavailableMessage {
    x11_unavailable: X11Problem,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginCommandsStoppedMessage {
    login_commands_stopped: String,
}

#[tauri::command]
pub async fn local_terminal_shells() -> Vec<LocalShell> {
    local_shells().await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedLocalTerminal {
    id: TerminalId,
    shell_program: String,
    wsl_distribution: Option<String>,
}

/// Opens a Local terminal with the selected shell or the user's system default.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri injects each managed state as an argument.
pub async fn local_terminal_open(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    settings: State<'_, SettingsState>,
    output_directory: State<'_, TerminalOutputDirectory>,
    size: TerminalSize,
    on_event: Channel<InvokeResponseBody>,
    cwd: Option<PathBuf>,
    shell_id: Option<String>,
) -> CommandResult<OpenedLocalTerminal> {
    let (command, wsl_distribution) = match shell_id.as_deref() {
        Some(id) => match local_shell_command(id).await {
            Some(command) => (command, id.strip_prefix("wsl:").map(str::to_owned)),
            None => {
                send_json(
                    &on_event,
                    &LocalShellFallbackMessage {
                        local_shell_fallback: true,
                    },
                );
                (ShellCommand::default_shell(), None)
            }
        },
        None => (ShellCommand::default_shell(), None),
    };
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let command = match cwd {
        // portable-pty selects the user's home when this path is no longer a directory.
        Some(path) if path.is_absolute() => command.cwd(path),
        _ => command,
    };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let _ = cwd;
    let settings = terminal_settings(&settings);
    let (route, output) = terminal_output(
        "Local",
        None,
        size,
        settings
            .auto_log
            .then(|| output_directory.log_options(&settings)),
        TerminalDelivery {
            webview: window.label().into(),
            events: on_event,
            prompts: None,
        },
    );
    let pty = LocalPty::spawn_with_flow(
        command,
        size,
        output.flow(),
        output.wrap(channel_sink(route.clone())),
    )?;
    let shell_program = pty.shell_program().to_owned();
    let id = registry.insert_with_output(Box::new(pty), output);
    track_terminal(&window, &registry, id, route)?;
    Ok(OpenedLocalTerminal {
        id,
        shell_program,
        wsl_distribution,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalWslPaths {
    shell_program: String,
    paths: Vec<String>,
}

/// Translates dropped file paths using the running WSL distribution's mounts and login shell.
#[tauri::command]
pub async fn local_terminal_wsl_paths(
    distribution: String,
    paths: Vec<String>,
) -> Option<LocalWslPaths> {
    let (shell_program, paths) = local_wsl_paths(&distribution, &paths).await?;
    Some(LocalWslPaths {
        shell_program,
        paths,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedRemoteTerminal {
    id: TerminalId,
    saved_host: bool,
}

/// Opens a Terminal on a Host, connecting first (through its Jump
/// hosts, if any) if needed. Progress and questions for the user arrive on
/// `on_prompt`. Answer questions with `prompt_answer`. If the Connection drops later, the Terminal
/// reconnects on its own, sending attempt states alongside progress and questions on `on_prompt`.
/// A split can supply the working directory for its initial shell. A pane
/// restored after a restart passes the Durable Terminal it showed (`durable`)
/// to attach to it again instead of starting a shell.
/// See `terminal_reconnect`.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri injects each managed state as an argument.
pub async fn remote_terminal_open(
    window: WebviewWindow,
    webview: Webview,
    registry: State<'_, TerminalRegistry>,
    settings: State<'_, SettingsState>,
    pending_screens: State<'_, Arc<PendingScreens>>,
    output_directory: State<'_, TerminalOutputDirectory>,
    durable_support: State<'_, DurableSupportState>,
    host_id: HostId,
    size: TerminalSize,
    on_event: Channel<InvokeResponseBody>,
    on_prompt: Channel<PromptRequest>,
    cwd: Option<String>,
    expected_target: Option<QuickConnectTarget>,
    durable: Option<DurableAttach>,
    tmux_session: Option<TmuxSession>,
) -> CommandResult<OpenedRemoteTerminal> {
    let app = window.app_handle().clone();
    let route = Arc::new(HostRoute::lookup(&app, &host_id).await?);
    let host = route.host();
    // A saved Host may be edited in another window while link approval is pending.
    if expected_target
        .as_ref()
        .is_some_and(|target| !target.matches_host(host))
    {
        return Err(ConnectError::SshLinkTargetChanged.into());
    }
    let expected_target = expected_target.map(Arc::new);
    let saved_host = matches!(route.as_ref(), HostRoute::Saved(_));
    let settings = terminal_settings(&settings);
    let (channel_route, output) = terminal_output(
        &host.name,
        Some(&host.address),
        size,
        (saved_host && settings.auto_log).then(|| output_directory.log_options(&settings)),
        TerminalDelivery {
            webview: webview.label().into(),
            events: on_event,
            prompts: Some(PromptEndpoint {
                pending: windows::prompts(&window)?,
                channel: on_prompt,
            }),
        },
    );
    let metadata = saved_host.then(|| {
        let channel_route = channel_route.clone();
        let pending_screens = pending_screens.inner().clone();
        let screen = move |lines| {
            let route = channel_route.lock();
            pending_screens.request(&route.delivery.webview, &route.delivery.events, lines)
        };
        Arc::new(SavedTerminalMetadata::new(host_id.clone()).with_screen_reader(screen))
    });
    let observed = metadata.clone();
    let host = host.clone();
    let prompt_route = channel_route.clone();
    let prompter = Arc::new(ChannelPrompter::routed(move || {
        prompt_route.lock().delivery.prompts.clone()
    }));
    let prompts = prompter.clone();
    let connect_app = app.clone();
    let connect = move || {
        let (app, route, prompter) = (connect_app.clone(), Arc::clone(&route), prompts.clone());
        let expected_target = expected_target.clone();
        async move {
            route
                .connect(&app, prompter, expected_target.as_deref())
                .await
        }
    };
    let mut options = RemoteTerminalOptions::for_host(&host, settings.shell_integration);
    options.initial_cwd = cwd;
    options.tmux_session = tmux_session;
    options.flow = output.flow();
    options.in_terminal_transfer = InTerminalTransfer::new(Arc::new(TerminalTransferEnd {
        app: app.clone(),
        route: channel_route.clone(),
        host: saved_host.then(|| host_id.clone()),
    }));
    // Temporary Hosts never place files on the server.
    if saved_host && host.durable_terminal {
        match durable {
            Some(DurableAttach {
                id,
                from,
                integrated,
                check,
            }) => {
                options.durable = Some(id);
                options.resume_from = Some(from);
                options.resume_integrated = integrated;
                options.resume_check = check;
            }
            None => options.durable = Some(DurableId::random()),
        }
        // A saved screen of it records where its output goes on.
        options.screen = Some(output.buffer());
    }
    let (reconnect_app, reconnect_host_id) = (app.clone(), host_id.clone());
    let mut sink = channel_sink(channel_route.clone());
    let terminal = RemoteTerminal::open_with_progress(
        connect,
        options,
        size,
        output.wrap(move |event| {
            if let Some(metadata) = &observed {
                metadata.observe(&event);
            }
            if let Some(command) = history_command(&event) {
                let app = reconnect_app.clone();
                let host_id = reconnect_host_id.clone();
                let command = command.to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    command_history::record(&app, &host_id, &command);
                });
            }
            let reconnected = matches!(
                event,
                TerminalEvent::Connection(ConnectionState::Connected | ConnectionState::Resumed)
            );
            sink(event);
            if reconnected {
                detect_os_on_current_connection(reconnect_app.clone(), reconnect_host_id.clone());
            }
        }),
        host,
        prompter,
    )
    .await?;
    if let Some(status) = terminal.durable() {
        durable_support.record(&host_id, status);
    }
    // Open the PTY before using another session channel on the same SSH transport.
    detect_os_on_current_connection(app, host_id);
    let id = registry.insert_with_metadata(Box::new(terminal), output, metadata);
    track_terminal(&window, &registry, id, channel_route)?;
    Ok(OpenedRemoteTerminal { id, saved_host })
}

/// The command line Command history records for `event`: only one the
/// Shell integration hook reported, never one output imitated.
fn history_command(event: &TerminalEvent) -> Option<&str> {
    match event {
        TerminalEvent::ShellIntegration(ShellIntegrationEvent::CommandStart {
            command_line: Some(command),
            trusted: true,
        }) => Some(command),
        _ => None,
    }
}

#[tauri::command]
pub fn terminal_set_title(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    title: String,
) -> CommandResult<()> {
    with_terminal(&window, id, || {
        registry.set_title(id, title);
        Ok(())
    })
}

/// Tries a remote Terminal's dropped Connection again now (the overlay's
/// "Reconnect" button).
#[tauri::command]
pub async fn terminal_reconnect(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
) -> CommandResult<()> {
    with_terminal(&window, id, || Ok(registry.reconnect(id)?))
}

/// Makes a Terminal's shell report its directory once, by typing a command
/// into it (the File panel's "sync" button, for shells without ShellIntegration).
#[tauri::command]
pub async fn terminal_report_cwd(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
) -> CommandResult<()> {
    with_terminal(&window, id, || {
        Ok(registry.write(id, REPORT_CWD.as_bytes())?)
    })
}

/// Follows a File panel only if the remote shell is still at the observed prompt.
#[tauri::command]
pub async fn terminal_follow_file_directory(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    prompt_id: u64,
    path: String,
) -> CommandResult<()> {
    with_terminal(&window, id, || {
        Ok(registry.follow_file_directory(id, prompt_id, &path)?)
    })
}

/// Sends one tmux command to a Terminal in tmux view and resolves with its
/// reply (an error once the Terminal leaves tmux view unanswered).
#[tauri::command]
pub async fn terminal_tmux_command(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    command: String,
) -> CommandResult<TmuxReply> {
    let reply = with_terminal(&window, id, || Ok(registry.tmux_command(id, &command)?))?;
    reply
        .await
        .map_err(|_| TerminalError::Io("the Terminal left tmux view".into()).into())
}

/// Fetches a tmux pane's history in a Terminal in tmux view: it comes as a
/// `tmuxHistory` message before the pane's later output, and this resolves
/// once it was sent (an error when tmux could not give it).
#[tauri::command]
pub async fn terminal_tmux_history(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    pane: PaneId,
) -> CommandResult<()> {
    let reply = with_terminal(&window, id, || Ok(registry.tmux_history(id, pane)?))?;
    let reply = reply
        .await
        .map_err(|_| TerminalError::Io("the Terminal left tmux view".into()))?;
    if reply.ok {
        Ok(())
    } else {
        Err(TerminalError::Io(reply.lines.join(" ")).into())
    }
}

/// Does one thing to tmux's windows and panes (or the tmux client's size) in
/// a Terminal in tmux view, as the command line the core builds for it, and
/// resolves with tmux's reply.
#[tauri::command]
pub async fn terminal_tmux_action(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    action: TmuxAction,
) -> CommandResult<TmuxReply> {
    terminal_tmux_command(window, registry, id, action.command_line()).await
}

/// Answers a question sent on a `remote_terminal_open` prompt channel.
#[tauri::command]
pub fn prompt_answer(window: WebviewWindow, id: u64, answer: PromptAnswer) {
    if let Ok(pending) = windows::prompts(&window) {
        pending.answer(id, answer);
    }
}

#[tauri::command]
pub async fn terminal_write(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    data: String,
    generation: Option<u64>,
) -> CommandResult<()> {
    with_terminal(&window, id, || {
        match generation {
            Some(generation) => registry.write_for_connection(id, generation, data.as_bytes())?,
            None => registry.write(id, data.as_bytes())?,
        }
        Ok(())
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionPathQuery {
    directory: String,
    prefix: String,
    directories_only: bool,
}

/// Lists a single directory on the exact transport the renderer observed.
#[tauri::command]
pub async fn terminal_completion_paths(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    generation: u64,
    query: CompletionPathQuery,
    on_start: Channel<()>,
) -> CommandResult<Option<DirectoryRead>> {
    let CompletionPathQuery {
        directory,
        prefix,
        directories_only,
    } = query;
    if !(directory.starts_with('/') || directory.starts_with("~/"))
        || directory.len() > 8192
        || directory.chars().any(char::is_control)
        || prefix.len() > 1024
        || prefix.contains('/')
        || prefix.chars().any(char::is_control)
    {
        return Err(FsError::InvalidName.into());
    }
    let request = on_start.id();
    let (route, connection, stopped) =
        windows::with_resources(&window, |resources| -> CommandResult<_> {
            let route = resources
                .terminals
                .get(&id)
                .ok_or(TerminalError::NotFound(id))?;
            let mut state = route.lock();
            let (current, connection) = registry.connection(id)?.ok_or(FsError::NotConnected)?;
            if current != generation {
                return Err(FsError::NotConnected.into());
            }
            let stopped = state
                .start_completion(request)
                .ok_or(FsError::NotConnected)?;
            Ok((Arc::clone(route), connection, stopped))
        })??;
    let result = if on_start.send(()).is_ok() {
        SftpFs::completion_paths(&connection, &directory, &prefix, directories_only, stopped).await
    } else {
        Ok(None)
    };
    route.lock().stop_completion(request);
    Ok(result?)
}

#[tauri::command]
pub fn terminal_completion_cancel(
    window: WebviewWindow,
    id: TerminalId,
    request: u32,
) -> CommandResult<()> {
    windows::with_resources(&window, |resources| {
        if let Some(route) = resources.terminals.get(&id) {
            route.lock().stop_completion(request);
        }
    })
}

/// The renderer has written `bytes` more of this Terminal's output.
#[tauri::command]
pub fn terminal_output_ack(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    bytes: usize,
) -> CommandResult<()> {
    with_terminal(&window, id, || Ok(registry.acknowledge_output(id, bytes)?))
}

/// Browse mode is on in this Terminal's view (`on`) or off: no idle
/// keepalive is typed while it is on.
#[tauri::command]
pub async fn terminal_set_browsing(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    on: bool,
) -> CommandResult<()> {
    with_terminal(&window, id, || Ok(registry.set_browsing(id, on)?))
}

#[tauri::command]
pub async fn terminal_resize(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    size: TerminalSize,
) -> CommandResult<()> {
    with_terminal(&window, id, || Ok(registry.resize(id, size)?))
}

/// Streams the latest scheduled keepalive round-trip time of this Window's Terminal.
#[tauri::command]
pub fn terminal_latency_start(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    on_sample: Channel<Option<u64>>,
) -> CommandResult<()> {
    let (samples, mut stopped) =
        windows::with_resources(&window, |resources| -> CommandResult<_> {
            let route = resources
                .terminals
                .get(&id)
                .ok_or(TerminalError::NotFound(id))?;
            let mut route = route.lock();
            let (_, connection) = registry.connection(id)?.ok_or(FsError::NotConnected)?;
            let stopped = route
                .start_latency(on_sample.id())
                .ok_or(FsError::NotConnected)?;
            Ok((connection.watch_keepalive_rtt(), stopped))
        })??;
    let Some(mut samples) = samples else {
        let _ = on_sample.send(None);
        return Ok(());
    };
    tauri::async_runtime::spawn(async move {
        loop {
            let sample = samples
                .borrow_and_update()
                .and_then(|duration| u64::try_from(duration.as_millis()).ok());
            if on_sample.send(sample).is_err() {
                return;
            }
            tokio::select! {
                biased;
                _ = &mut stopped => return,
                changed = samples.changed() => if changed.is_err() {
                    let _ = on_sample.send(None);
                    return;
                },
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn terminal_latency_stop(
    window: WebviewWindow,
    id: TerminalId,
    subscription: u32,
) -> CommandResult<()> {
    windows::with_resources(&window, |resources| {
        if let Some(route) = resources.terminals.get(&id) {
            route.lock().stop_latency(subscription);
        }
    })
}

/// What else ends with the Connection under remote Terminal `id`: the
/// other Terminals on it (in every Window), its Host's running Port
/// forwards, and whether "Connect only" holds it. File panels and transfers
/// on the Host end too; the question says so without counting them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectImpact {
    other_terminals: usize,
    forwards: usize,
    held: bool,
}

#[tauri::command]
pub fn terminal_disconnect_impact(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    forwards: State<'_, crate::commands::forwards::ForwardsState>,
    connections: State<'_, crate::commands::connections::ConnectionsState>,
    id: TerminalId,
) -> CommandResult<DisconnectImpact> {
    let connection = with_terminal(&window, id, || {
        Ok(registry.connection(id)?.map(|(_, connection)| connection))
    })?;
    let Some((connection, host)) =
        connection.zip(registry.saved_terminal(id).map(|t| t.host.clone()))
    else {
        return Ok(DisconnectImpact {
            other_terminals: 0,
            forwards: 0,
            held: false,
        });
    };
    let other_terminals = registry
        .saved_terminals()
        .into_iter()
        .filter(|(other, _)| *other != id)
        .filter(|(other, _)| {
            registry
                .connection(*other)
                .ok()
                .flatten()
                .is_some_and(|(_, shared)| Arc::ptr_eq(&shared, &connection))
        })
        .count();
    let forwards = forwards
        .forwarder
        .list()
        .iter()
        .filter(|event| {
            event.host_id == host
                && matches!(
                    event.status,
                    sshastra_core::forward::ForwardStatus::Running { .. }
                )
        })
        .count();
    Ok(DisconnectImpact {
        other_terminals,
        forwards,
        held: connections.holds(&host),
    })
}

/// Ends the Connection under this Window's remote Terminal `id` now (the
/// user gave up on an unresponsive one); everything on that Connection sees
/// it drop, and its Terminals wait for Reconnect instead of retrying.
#[tauri::command]
pub async fn terminal_disconnect(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
) -> CommandResult<()> {
    let connection = with_terminal(&window, id, || {
        Ok(registry.connection(id)?.map(|(_, connection)| connection))
    })?;
    if let Some(connection) = connection {
        connection.disconnect_now().await;
    }
    Ok(())
}

/// Closes Terminal `id`. With `detach`, a Durable Terminal keeps running on
/// its Host (its tab closed with Keep running, or its pane went away for
/// another reason); otherwise its shell ends. Other Terminals end either way.
#[tauri::command]
pub async fn terminal_close(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
    detach: Option<bool>,
) -> CommandResult<()> {
    if let Some(route) =
        windows::with_resources(&window, |resources| resources.terminals.remove(&id))?
    {
        {
            let mut route = route.lock();
            route.stop_live_subscriptions();
            route.invalidate_reviews();
        }
        if detach == Some(true) {
            registry.detach(id)?;
        } else {
            registry.close(id)?;
        }
    }
    Ok(())
}

pub(super) fn with_terminal<T>(
    window: &WebviewWindow,
    id: TerminalId,
    operation: impl FnOnce() -> CommandResult<T>,
) -> CommandResult<T> {
    windows::with_resources(window, |resources| {
        if !resources.terminals.contains_key(&id) {
            return Err(sshastra_core::terminal::TerminalError::NotFound(id).into());
        }
        operation()
    })?
}

fn track_terminal(
    window: &WebviewWindow,
    registry: &TerminalRegistry,
    id: TerminalId,
    route: Arc<TerminalRoute>,
) -> CommandResult<()> {
    if let Err(error) =
        windows::with_resources(window, |resources| resources.terminals.insert(id, route))
    {
        let _ = registry.close(id);
        return Err(error);
    }
    Ok(())
}

/// Starts writing Terminal output to a plain-text file.
#[tauri::command]
pub async fn terminal_log_start(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    settings: State<'_, SettingsState>,
    output_directory: State<'_, TerminalOutputDirectory>,
    id: TerminalId,
) -> CommandResult<()> {
    with_terminal(&window, id, || {
        registry.start_log(
            id,
            output_directory.log_options(&terminal_settings(&settings)),
        )?;
        Ok(())
    })
}

/// Finishes writing this Terminal's log and closes the file.
#[tauri::command]
pub async fn terminal_log_stop(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
) -> CommandResult<()> {
    with_terminal(&window, id, || Ok(registry.stop_log(id)?))
}

/// Starts recording Terminal output and size changes to an asciicast v2 file.
#[tauri::command]
pub async fn terminal_recording_start(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    settings: State<'_, SettingsState>,
    output_directory: State<'_, TerminalOutputDirectory>,
    id: TerminalId,
) -> CommandResult<()> {
    with_terminal(&window, id, || {
        registry.start_recording(id, &output_directory.resolve(&terminal_settings(&settings)))?;
        Ok(())
    })
}

/// Finishes writing this Terminal's Recording and closes the file.
#[tauri::command]
pub async fn terminal_recording_stop(
    window: WebviewWindow,
    registry: State<'_, TerminalRegistry>,
    id: TerminalId,
) -> CommandResult<()> {
    with_terminal(&window, id, || Ok(registry.stop_recording(id)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sshastra_core::terminal::tmux::WindowId;

    #[test]
    fn command_history_records_only_command_lines_the_hook_reported() {
        let started = |trusted| {
            TerminalEvent::ShellIntegration(ShellIntegrationEvent::CommandStart {
                command_line: Some("make".into()),
                trusted,
            })
        };
        assert_eq!(history_command(&started(true)), Some("make"));
        assert_eq!(history_command(&started(false)), None);
    }

    #[test]
    fn a_durable_terminal_message_carries_its_check_value_and_reads_it_back() {
        let attach: DurableAttach = serde_json::from_str(
            r#"{"id":"0123456789abcdef","from":7,"check":"0123456789abcdef0123456789abcdef"}"#,
        )
        .unwrap();
        assert_eq!(
            attach.check.as_ref().map(MarkerCheck::as_str),
            Some("0123456789abcdef0123456789abcdef")
        );
        assert!(serde_json::to_string(&DurableMessage::Durable(attach))
            .unwrap()
            .contains(r#""check":"0123456789abcdef0123456789abcdef""#));
        assert!(serde_json::from_str::<DurableAttach>(
            r#"{"id":"0123456789abcdef","from":7,"check":"not-a-check"}"#
        )
        .is_err());
    }

    #[test]
    fn tmux_view_changes_keep_their_wire_shape() {
        let json = |tmux| serde_json::to_string(&TmuxMessage { tmux }).unwrap();

        assert_eq!(
            json(TmuxViewMessage::Entered),
            r#"{"tmux":{"type":"entered"}}"#
        );
        assert_eq!(
            json(TmuxViewMessage::Left(TmuxLeft::Exited {
                message: Some("server exited".into())
            })),
            r#"{"tmux":{"type":"left","reason":"exited","message":"server exited"}}"#
        );
        assert_eq!(
            json(TmuxViewMessage::Left(TmuxLeft::ConnectionLost)),
            r#"{"tmux":{"type":"left","reason":"connectionLost"}}"#
        );
        assert_eq!(
            json(TmuxViewMessage::Notification {
                notification: Notification::LayoutChange {
                    window: WindowId(1),
                    layout: "b25d,80x24,0,0,2".into(),
                    visible_layout: None,
                    flags: "*".into(),
                }
            }),
            r#"{"tmux":{"type":"notification","notification":{"type":"layoutChange","window":1,"layout":"b25d,80x24,0,0,2","visibleLayout":null,"flags":"*"}}}"#
        );
        assert_eq!(
            serde_json::to_string(&tmux_output_message(PaneId(3), b"\x1b[1mhi\r\n")).unwrap(),
            r#"{"tmuxOutput":{"pane":3,"data":"G1sxbWhpDQo="}}"#
        );
        assert_eq!(
            serde_json::to_string(&tmux_history_message(PaneId(3), b"\x1bc$ ")).unwrap(),
            r#"{"tmuxHistory":{"pane":3,"data":"G2MkIA=="}}"#
        );
        assert_eq!(
            json(TmuxViewMessage::Session {
                session: sshastra_core::terminal::tmux::TmuxSession {
                    socket: "/tmp/tmux-1000/default".into(),
                    server: 42,
                    session: sshastra_core::terminal::tmux::SessionId(3),
                    created: 1_700_000_000,
                }
            }),
            r#"{"tmux":{"type":"session","session":{"socket":"/tmp/tmux-1000/default","server":42,"session":3,"created":1700000000}}}"#
        );
        assert_eq!(
            json(TmuxViewMessage::NotResumed),
            r#"{"tmux":{"type":"notResumed"}}"#
        );
        assert_eq!(
            serde_json::to_string(&TmuxReply {
                ok: true,
                lines: vec!["@1 1".into()]
            })
            .unwrap(),
            r#"{"ok":true,"lines":["@1 1"]}"#
        );
    }
}
