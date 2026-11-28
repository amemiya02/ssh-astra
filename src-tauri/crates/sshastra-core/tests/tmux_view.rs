//! tmux view against tmux in Docker: once `tmux -CC` starts in a remote
//! Terminal, the Terminal reports tmux's windows and panes and answers to
//! tmux commands instead of showing the protocol; when control mode ends, or
//! the Connection drops, the Terminal is an ordinary one again. The screen,
//! the output offsets and the Terminal log never hold control mode bytes.

mod support;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter,
    RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::tmux::{ControlEvent, Notification, TmuxEvent, TmuxLeft, WindowId};
use sshastra_core::terminal::{
    ConnectionState, OutputBuffer, TerminalEvent, TerminalId, TerminalOutput, TerminalRegistry,
    TerminalSize,
};
use support::{Service, Sshd};
use tokio::sync::mpsc;

const SIZE: TerminalSize = TerminalSize {
    cols: 100,
    rows: 30,
};
const WAIT: Duration = Duration::from_secs(30);

struct TrustingPrompter;

impl Prompter for TrustingPrompter {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::SaveAndTrust })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(support::PASSWORD)) })
    }
}

fn host(sshd: &Sshd) -> Host {
    Host {
        id: HostId::from(format!("tmux-{}", sshd.port)),
        name: "tmux".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: sshd.host.clone(),
        port: sshd.port,
        user: sshd.user.into(),
        auth: HostAuth::Password,
        jump_host: None,
        group_id: None,
        terminal_scheme: None,
        identities_only: false,
        forward_agent: false,
        allow_legacy_algorithms: false,
        open_on_startup: false,
        agent_access: Default::default(),
        proxy: Default::default(),
        keepalive_seconds: None,
        post_login_command: None,
        terminal_charset: None,
        terminal_backspace: None,
        default_directory: None,
        forwards: Vec::new(),
        bookmarks: Vec::new(),
        open_ssh_source: None,
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
    }
}

/// A remote Terminal with Shell integration and a Terminal log, the screen
/// its output draws, and the tmux events it sent.
struct Shell {
    registry: TerminalRegistry,
    id: TerminalId,
    rx: mpsc::UnboundedReceiver<TerminalEvent>,
    screen: vt100::Parser,
    output: Vec<u8>,
    buffer: OutputBuffer,
    tmux: Vec<TmuxEvent>,
    connection: Option<ConnectionState>,
    log: PathBuf,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
}

impl Shell {
    async fn open(sshd: &Sshd) -> Self {
        let known_hosts = tempfile::tempdir().unwrap();
        let logs = tempfile::tempdir().unwrap();
        let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
            known_hosts.path().join("known_hosts"),
        )));
        let host = host(sshd);
        let options = RemoteTerminalOptions::for_host(&host, true);
        let connect = move || {
            let (manager, host) = (manager.clone(), host.clone());
            async move { manager.connect(&host, Arc::new(TrustingPrompter)).await }
        };
        let output = Arc::new(TerminalOutput::new("tmux", SIZE, None, |_, _| {}));
        let buffer = output.buffer();
        let (tx, rx) = mpsc::unbounded_channel();
        let terminal = RemoteTerminal::open_with(
            connect,
            options,
            SIZE,
            output.wrap(move |event| {
                let _ = tx.send(event);
            }),
        )
        .await
        .unwrap();
        let registry = TerminalRegistry::default();
        let id = registry.insert_with_output(Box::new(terminal), output);
        let log = registry.start_log(id, logs.path()).unwrap();
        let mut shell = Self {
            registry,
            id,
            rx,
            screen: vt100::Parser::new(SIZE.rows, SIZE.cols, 1000),
            output: Vec::new(),
            buffer,
            tmux: Vec::new(),
            connection: None,
            log,
            _dirs: (known_hosts, logs),
        };
        shell.wait_for(|shell| shell.text().ends_with('$')).await;
        shell
    }

    fn take(&mut self, event: TerminalEvent) {
        match event {
            TerminalEvent::Output(bytes) => {
                self.screen.process(&bytes);
                self.output.extend_from_slice(&bytes);
            }
            TerminalEvent::Tmux(event) => self.tmux.push(event),
            TerminalEvent::Connection(state) => self.connection = Some(state),
            TerminalEvent::Exit { code } => panic!("the Terminal ended ({code:?})"),
            _ => {}
        }
    }

    async fn wait_for(&mut self, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + WAIT;
        while !done(self) {
            let left = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Some(event)) => self.take(event),
                _ => panic!(
                    "timed out; screen:\n{}\ntmux events: {:#?}",
                    self.text(),
                    self.tmux
                ),
            }
        }
    }

    /// Takes events until output pauses.
    async fn settle(&mut self) {
        while let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(500), self.rx.recv()).await
        {
            self.take(event);
        }
    }

    fn type_line(&self, line: &str) {
        self.registry
            .write(self.id, format!("{line}\r").as_bytes())
            .unwrap();
    }

    fn tmux_command(&self, command: &str) {
        self.registry.tmux_command(self.id, command).unwrap();
    }

    fn text(&self) -> String {
        self.screen.screen().contents().trim_end().to_owned()
    }

    fn in_view(&self) -> bool {
        self.tmux.iter().fold(false, |in_view, event| match event {
            TmuxEvent::Entered => true,
            TmuxEvent::Left(_) => false,
            TmuxEvent::Control(_) => in_view,
        })
    }

    fn notified(&self, wanted: impl Fn(&Notification) -> bool) -> bool {
        self.tmux.iter().any(
            |event| matches!(event, TmuxEvent::Control(ControlEvent::Notification(n)) if wanted(n)),
        )
    }

    fn has_pane_output(&self) -> bool {
        self.tmux
            .iter()
            .any(|event| matches!(event, TmuxEvent::Control(ControlEvent::Output { .. })))
    }

    fn windows_added(&self) -> Vec<WindowId> {
        self.tmux
            .iter()
            .filter_map(|event| match event {
                TmuxEvent::Control(ControlEvent::Notification(Notification::WindowAdd {
                    window,
                })) => Some(*window),
                _ => None,
            })
            .collect()
    }

    fn replies(&self) -> Vec<bool> {
        self.tmux
            .iter()
            .filter_map(|event| match event {
                TmuxEvent::Control(ControlEvent::Reply {
                    ok,
                    from_this_client: true,
                    ..
                }) => Some(*ok),
                _ => None,
            })
            .collect()
    }
}

fn session_name() -> String {
    format!("tv{}", &uuid::Uuid::new_v4().simple().to_string()[..6])
}

fn assert_no_protocol(what: &str, text: &str) {
    for word in ["%begin", "%output", "%window-add", "%exit", "P1000p"] {
        assert!(!text.contains(word), "{what} shows {word:?}:\n{text}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn control_mode_reports_windows_and_panes_and_leaving_it_gives_the_shell_back() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd).await;
    let session = session_name();

    shell.type_line(&format!("tmux -CC -f /dev/null new-session -s {session}"));
    shell
        .wait_for(|shell| {
            shell.in_view()
                && shell.notified(|n| matches!(n, Notification::WindowAdd { .. }))
                && shell.notified(
                    |n| matches!(n, Notification::SessionChanged { name, .. } if *name == session),
                )
                && shell.has_pane_output()
        })
        .await;
    let screen_before = shell.buffer.end();

    // Keys typed into the Terminal itself do not reach tmux.
    shell.type_line("new-window");
    shell.tmux_command("split-window -h");
    shell
        .wait_for(|shell| {
            shell.notified(
                |n| matches!(n, Notification::LayoutChange { layout, .. } if layout.contains('{')),
            ) && shell.notified(|n| matches!(n, Notification::WindowPaneChanged { .. }))
        })
        .await;
    shell.tmux_command("new-window");
    shell
        .wait_for(|shell| {
            shell.windows_added().len() == 2
                && shell.notified(|n| matches!(n, Notification::SessionWindowChanged { .. }))
        })
        .await;
    shell.tmux_command("no-such-command");
    shell.wait_for(|shell| shell.replies().len() == 3).await;
    assert_eq!(shell.replies(), [true, true, false]);
    // The keys typed into the Terminal opened no third window.
    assert_eq!(shell.windows_added().len(), 2, "{:#?}", shell.tmux);

    shell.tmux_command("detach-client");
    shell.wait_for(|shell| !shell.in_view()).await;
    assert!(matches!(
        shell.tmux.last(),
        Some(TmuxEvent::Left(TmuxLeft::Exited { .. }))
    ));
    shell.wait_for(|shell| shell.text().ends_with('$')).await;

    shell.type_line("echo after-$((40+2))");
    shell
        .wait_for(|shell| shell.text().contains("after-42"))
        .await;
    shell.settle().await;
    // Nothing tmux printed in control mode reached the screen, the offsets
    // or the log: the screen grew by what the shell printed afterwards only.
    assert!(shell.buffer.end() - screen_before < 400);
    assert_eq!(shell.buffer.end(), shell.output.len() as u64);
    assert_no_protocol("the screen", &shell.text());
    assert_no_protocol("the output", &String::from_utf8_lossy(&shell.output));
    shell.registry.stop_log(shell.id).unwrap();
    assert_no_protocol("the log", &std::fs::read_to_string(&shell.log).unwrap());
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dropped_connection_leaves_tmux_view_for_the_new_shell() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let mut shell = Shell::open(&sshd).await;
    let session = session_name();
    shell.type_line(&format!("tmux -CC -f /dev/null new-session -s {session}"));
    shell
        .wait_for(|shell| {
            shell.in_view() && shell.notified(|n| matches!(n, Notification::SessionChanged { .. }))
        })
        .await;

    sshd.drop_connections();
    shell
        .wait_for(|shell| shell.connection == Some(ConnectionState::Connected))
        .await;
    assert!(!shell.in_view());
    assert!(shell
        .tmux
        .contains(&TmuxEvent::Left(TmuxLeft::ConnectionLost)));
    shell.wait_for(|shell| shell.text().ends_with('$')).await;
    shell.type_line("echo back-$((40+2))");
    shell
        .wait_for(|shell| shell.text().contains("back-42"))
        .await;
    // The tmux session goes on on the Host, ready to be attached again.
    assert!(sshd
        .run_as_tester("tmux list-sessions -F '#S'")
        .lines()
        .any(|name| name == session));
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}
