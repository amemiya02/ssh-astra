//! tmux view against tmux in Docker: once `tmux -CC` starts in a remote
//! Terminal, the Terminal reports tmux's windows and panes and answers to
//! tmux commands instead of showing the protocol; when control mode ends, or
//! the Connection drops, the Terminal is an ordinary one again. The screen,
//! the output offsets and the Terminal log never hold control mode bytes.
//! New windows and splits come with their layouts and their panes' output,
//! and a pane's output nobody acknowledges holds the Terminal back like
//! screen output does.

mod support;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter,
    RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::tmux::{
    ControlEvent, Notification, PaneId, TmuxEvent, TmuxLeft, TmuxReply, WindowId,
};
use sshastra_core::terminal::{
    ConnectionState, OutputBuffer, OutputFlow, TerminalEvent, TerminalId, TerminalOutput,
    TerminalRegistry, TerminalSize,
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
    /// Each pane's output, unescaped.
    panes: HashMap<PaneId, Vec<u8>>,
    flow: OutputFlow,
    /// Whether pane output is acknowledged as it arrives (screen output
    /// always is).
    ack_panes: bool,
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
        let mut options = RemoteTerminalOptions::for_host(&host, true);
        let connect = move || {
            let (manager, host) = (manager.clone(), host.clone());
            async move { manager.connect(&host, Arc::new(TrustingPrompter)).await }
        };
        let output = Arc::new(TerminalOutput::new("tmux", SIZE, None, |_, _| {}));
        let buffer = output.buffer();
        let flow = output.flow();
        options.flow = flow.clone();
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
            panes: HashMap::new(),
            flow,
            ack_panes: true,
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
                self.registry
                    .acknowledge_output(self.id, bytes.len())
                    .unwrap();
            }
            TerminalEvent::Tmux(TmuxEvent::Control(ControlEvent::Output { pane, data })) => {
                if self.ack_panes {
                    self.registry
                        .acknowledge_output(self.id, data.len())
                        .unwrap();
                }
                self.panes.entry(pane).or_default().extend_from_slice(&data);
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
        let _ = self.registry.tmux_command(self.id, command).unwrap();
    }

    /// Sends a tmux command and takes events until its reply comes.
    async fn tmux_reply(&mut self, command: &str) -> TmuxReply {
        let mut reply = self.registry.tmux_command(self.id, command).unwrap();
        let deadline = tokio::time::sleep(WAIT);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                answer = &mut reply => return answer.expect("tmux answered"),
                Some(event) = self.rx.recv() => self.take(event),
                () = &mut deadline => panic!("no reply to {command:?}; tmux events: {:#?}", self.tmux),
            }
        }
    }

    fn pane_text(&self, pane: PaneId) -> String {
        String::from_utf8_lossy(self.panes.get(&pane).map_or(&[][..], Vec::as_slice)).into_owned()
    }

    fn layout_of(&self, window: WindowId) -> Option<&str> {
        self.tmux.iter().rev().find_map(|event| match event {
            TmuxEvent::Control(ControlEvent::Notification(Notification::LayoutChange {
                window: changed,
                layout,
                ..
            })) if *changed == window => Some(layout.as_str()),
            _ => None,
        })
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
        !self.panes.is_empty()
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

fn pane_id(word: &str) -> PaneId {
    PaneId(word.strip_prefix('%').unwrap().parse().unwrap())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn new_windows_and_splits_come_with_their_layouts_and_their_panes_output() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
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

    // What the app asks for when it enters tmux view.
    let listed = shell
        .tmux_reply(concat!(
            "list-windows -F \"#{window_id} #{window_active} #{pane_id} ",
            "#{window_layout} #{window_visible_layout} #{window_name}\""
        ))
        .await;
    assert!(listed.ok);
    assert_eq!(listed.lines.len(), 1, "{listed:?}");
    let words: Vec<_> = listed.lines[0].split(' ').collect();
    assert!(words[0].starts_with('@') && words[1] == "1", "{listed:?}");
    assert!(words[2].starts_with('%'), "{listed:?}");
    // Not zoomed: what is shown is the whole layout.
    assert!(words[3].contains('x') && words[4] == words[3], "{listed:?}");

    shell.tmux_command("new-window");
    shell
        .wait_for(|shell| shell.windows_added().len() == 2)
        .await;
    let window = shell.windows_added()[1];
    shell.tmux_command(&format!("split-window -h -t @{}", window.0));
    shell
        .wait_for(|shell| {
            shell
                .layout_of(window)
                .is_some_and(|layout| layout.contains('{'))
        })
        .await;

    let panes = shell
        .tmux_reply(&format!("list-panes -t @{} -F '#{{pane_id}}'", window.0))
        .await;
    assert_eq!(panes.lines.len(), 2, "{panes:?}");
    let layout = shell.layout_of(window).unwrap().to_owned();
    for pane in panes.lines.iter().map(|word| pane_id(word)) {
        // The layout's leaves end with their pane numbers.
        assert!(
            layout.contains(&format!(",{},", pane.0)) || layout.contains(&format!(",{}}}", pane.0)),
            "{layout} names {pane:?}"
        );
        shell
            .wait_for(|shell| shell.pane_text(pane).contains('$'))
            .await;
    }
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_panes_unacknowledged_output_holds_the_terminal_back() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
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
    let pane = shell.tmux_reply("display-message -p '#{pane_id}'").await;
    let pane = pane_id(&pane.lines[0]);
    shell
        .wait_for(|shell| shell.pane_text(pane).contains('$'))
        .await;

    shell.ack_panes = false;
    shell.tmux_command(&format!("send-keys -t %{} -l 'seq 1 300000'", pane.0));
    shell.tmux_command(&format!("send-keys -t %{} Enter", pane.0));
    shell.wait_for(|shell| shell.flow.is_paused()).await;
    shell.settle().await;
    assert!(shell.flow.is_paused());
    assert!(shell.flow.unacknowledged() <= OutputFlow::HIGH_WATER + 64 * 1024);
    assert!(!shell.pane_text(pane).contains("\r\n300000\r\n"));

    shell.ack_panes = true;
    shell
        .registry
        .acknowledge_output(shell.id, shell.flow.unacknowledged())
        .unwrap();
    shell
        .wait_for(|shell| shell.pane_text(pane).contains("\r\n300000\r\n"))
        .await;
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}
