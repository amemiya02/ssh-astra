//! tmux view against tmux in Docker: once `tmux -CC` starts in a remote
//! Terminal, the Terminal reports tmux's windows and panes and answers to
//! tmux commands instead of showing the protocol; when control mode ends, or
//! the Connection drops, the Terminal is an ordinary one again. The screen,
//! the output offsets and the Terminal log never hold control mode bytes.
//! New windows and splits come with their layouts and their panes' output,
//! and a pane's output nobody acknowledges holds the Terminal back like
//! screen output does. What the app does to tmux's windows and panes
//! (`TmuxAction`) happens in tmux, and the layout tmux then notifies, which
//! the app shows, is tmux's own. Panes of a session that already ran come
//! with their history, and after a drop (or a restart) the Terminal attaches
//! to the very session it showed, or stays at its shell and says so.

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
    ControlEvent, Direction, Notification, PaneId, SplitOrientation, TmuxAction, TmuxEvent,
    TmuxLeft, TmuxReply, TmuxSession, WindowId,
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
        forward_x11: false,
        allow_legacy_algorithms: false,
        open_on_startup: false,
        agent_access: Default::default(),
        proxy: Default::default(),
        keepalive_seconds: None,
        post_login_commands: Vec::new(),
        terminal_charset: None,
        terminal_backspace: None,
        default_directory: None,
        forwards: Vec::new(),
        bookmarks: Vec::new(),
        open_ssh_source: None,
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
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
    /// Each pane's output, unescaped, from its last history on.
    panes: HashMap<PaneId, Vec<u8>>,
    /// Each pane's last history.
    histories: HashMap<PaneId, Vec<u8>>,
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
        let mut shell = Self::open_with(sshd, |_| {}).await;
        shell.wait_for(|shell| shell.text().ends_with('$')).await;
        shell
    }

    async fn open_with(sshd: &Sshd, set: impl FnOnce(&mut RemoteTerminalOptions)) -> Self {
        let known_hosts = tempfile::tempdir().unwrap();
        let logs = tempfile::tempdir().unwrap();
        let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
            known_hosts.path().join("known_hosts"),
        )));
        let host = host(sshd);
        let mut options = RemoteTerminalOptions::for_host(&host, true);
        set(&mut options);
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
        Self {
            registry,
            id,
            rx,
            screen: vt100::Parser::new(SIZE.rows, SIZE.cols, 1000),
            output: Vec::new(),
            buffer,
            tmux: Vec::new(),
            panes: HashMap::new(),
            histories: HashMap::new(),
            flow,
            ack_panes: true,
            connection: None,
            log,
            _dirs: (known_hosts, logs),
        }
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
            TerminalEvent::Tmux(TmuxEvent::History { pane, data }) => {
                self.registry
                    .acknowledge_output(self.id, data.len())
                    .unwrap();
                self.panes.insert(pane, data.clone());
                self.histories.insert(pane, data);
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
        drop(self.registry.tmux_command(self.id, command).unwrap());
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

    /// Fetches a pane's history and takes events until it came.
    async fn history(&mut self, pane: PaneId) -> String {
        self.histories.remove(&pane);
        let mut reply = self.registry.tmux_history(self.id, pane).unwrap();
        let deadline = tokio::time::sleep(WAIT);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                answer = &mut reply => {
                    assert!(answer.expect("tmux answered").ok, "no history of {pane:?}");
                    break;
                }
                Some(event) = self.rx.recv() => self.take(event),
                () = &mut deadline => panic!("no history of {pane:?}"),
            }
        }
        // The reply may overtake the history it follows.
        self.wait_for(|shell| shell.histories.contains_key(&pane))
            .await;
        String::from_utf8_lossy(&self.histories[&pane]).into_owned()
    }

    fn entered(&self) -> usize {
        self.tmux
            .iter()
            .filter(|event| **event == TmuxEvent::Entered)
            .count()
    }

    fn session(&self) -> Option<&TmuxSession> {
        self.tmux.iter().rev().find_map(|event| match event {
            TmuxEvent::Session(session) => Some(session),
            _ => None,
        })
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
            _ => in_view,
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

/// A tmux window's layout as tmux describes it (`#{window_layout}`), read
/// here independently of the app's parser.
#[derive(Debug, Clone, PartialEq)]
enum Cell {
    Pane {
        pane: u32,
        cols: u32,
        rows: u32,
    },
    Split {
        horizontal: bool,
        cols: u32,
        rows: u32,
        children: Vec<Cell>,
    },
}

impl Cell {
    fn parse(description: &str) -> Self {
        let (_checksum, rest) = description.split_once(',').unwrap();
        let mut chars = rest.chars().peekable();
        let cell = Self::read(&mut chars);
        assert!(chars.next().is_none(), "{description}");
        cell
    }

    fn read(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> Self {
        let number = |chars: &mut std::iter::Peekable<std::str::Chars<'_>>| {
            let mut digits = String::new();
            while let Some(c) = chars.next_if(char::is_ascii_digit) {
                digits.push(c);
            }
            digits.parse::<u32>().unwrap()
        };
        let cols = number(chars);
        assert_eq!(chars.next(), Some('x'));
        let rows = number(chars);
        for _ in 0..2 {
            assert_eq!(chars.next(), Some(','));
            number(chars);
        }
        match chars.next() {
            Some(',') => Self::Pane {
                pane: number(chars),
                cols,
                rows,
            },
            Some(open @ ('{' | '[')) => {
                let mut children = vec![Self::read(chars)];
                while chars.next_if_eq(&',').is_some() {
                    children.push(Self::read(chars));
                }
                assert_eq!(chars.next(), Some(if open == '{' { '}' } else { ']' }));
                Self::Split {
                    horizontal: open == '{',
                    cols,
                    rows,
                    children,
                }
            }
            other => panic!("not a layout cell: {other:?}"),
        }
    }

    fn panes(&self) -> Vec<u32> {
        match self {
            Self::Pane { pane, .. } => vec![*pane],
            Self::Split { children, .. } => children.iter().flat_map(Self::panes).collect(),
        }
    }

    fn width_of(&self, wanted: u32) -> Option<u32> {
        match self {
            Self::Pane { pane, cols, .. } => (*pane == wanted).then_some(*cols),
            Self::Split { children, .. } => children.iter().find_map(|c| c.width_of(wanted)),
        }
    }

    /// Split orientations from the root, `h` side by side, `v` stacked, and
    /// panes as `%n`.
    fn shape(&self) -> String {
        match self {
            Self::Pane { pane, .. } => format!("%{pane}"),
            Self::Split {
                horizontal,
                children,
                ..
            } => {
                let inner: Vec<_> = children.iter().map(Self::shape).collect();
                format!(
                    "{}({})",
                    if *horizontal { 'h' } else { 'v' },
                    inner.join(" ")
                )
            }
        }
    }
}

impl Shell {
    /// Sends what the app sends for `action` and takes events until tmux
    /// answers it.
    async fn act(&mut self, action: TmuxAction) {
        let reply = self.tmux_reply(&action.command_line()).await;
        assert!(reply.ok, "{action:?}: {reply:?}");
    }

    /// The window's layout once the one tmux last notified (what the app
    /// shows) is tmux's current one.
    async fn settled_layout(&mut self, window: WindowId) -> (Cell, u32, u32) {
        let deadline = Instant::now() + WAIT;
        loop {
            let listed = self
                .tmux_reply(&format!(
                    "display-message -p -t @{} '#{{window_layout}}'",
                    window.0
                ))
                .await;
            let current = listed.lines[0].clone();
            if self.layout_of(window) == Some(current.as_str()) {
                let cell = Cell::parse(&current);
                let (Cell::Pane { cols, rows, .. } | Cell::Split { cols, rows, .. }) = cell.clone();
                return (cell, cols, rows);
            }
            assert!(
                Instant::now() < deadline,
                "tmux notified {:?}, its layout is {current}",
                self.layout_of(window)
            );
            self.settle().await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_the_app_does_to_panes_and_windows_happens_in_tmux_and_comes_back_as_tmuxs_layout() {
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
    let ids = shell
        .tmux_reply("display-message -p '#{window_id} #{pane_id}'")
        .await;
    let (window, first) = ids.lines[0].split_once(' ').unwrap();
    let window = WindowId(window[1..].parse().unwrap());
    let p1 = pane_id(first);

    // The size the app measured for its tmux tabs becomes the window's.
    shell
        .act(TmuxAction::RefreshClient {
            cols: 120,
            rows: 40,
        })
        .await;
    shell
        .wait_for(|shell| {
            shell
                .layout_of(window)
                .is_some_and(|l| l.contains("120x40"))
        })
        .await;
    assert_eq!(shell.settled_layout(window).await.1, 120);

    // Split beside, then below the new pane.
    shell
        .act(TmuxAction::SplitPane {
            pane: p1,
            orientation: SplitOrientation::Horizontal,
        })
        .await;
    let (layout, cols, rows) = shell.settled_layout(window).await;
    assert_eq!((cols, rows), (120, 40));
    let p2 = PaneId(layout.panes()[1]);
    assert_eq!(layout.shape(), format!("h(%{} %{})", p1.0, p2.0));
    shell
        .act(TmuxAction::SplitPane {
            pane: p2,
            orientation: SplitOrientation::Vertical,
        })
        .await;
    let (layout, ..) = shell.settled_layout(window).await;
    let p3 = PaneId(layout.panes()[2]);
    assert_eq!(
        layout.shape(),
        format!("h(%{} v(%{} %{}))", p1.0, p2.0, p3.0)
    );

    // A divider dragged to a width, then a keyboard step to the right.
    shell
        .act(TmuxAction::ResizePaneTo {
            pane: p1,
            cols: Some(50),
            rows: None,
        })
        .await;
    let (layout, ..) = shell.settled_layout(window).await;
    assert_eq!(layout.width_of(p1.0), Some(50));
    shell
        .act(TmuxAction::ResizePane {
            pane: p1,
            direction: Direction::Right,
            cells: 5,
        })
        .await;
    let (layout, ..) = shell.settled_layout(window).await;
    assert_eq!(layout.width_of(p1.0), Some(55));

    // Dropped in the middle of another pane: they trade places.
    shell
        .act(TmuxAction::SwapPane {
            source: p1,
            target: p3,
        })
        .await;
    let (layout, ..) = shell.settled_layout(window).await;
    assert_eq!(
        layout.shape(),
        format!("h(%{} v(%{} %{}))", p3.0, p2.0, p1.0)
    );
    // Dropped on another pane's lower half: it goes below that pane.
    shell
        .act(TmuxAction::MovePane {
            source: p1,
            target: p3,
            side: Direction::Down,
        })
        .await;
    let (layout, ..) = shell.settled_layout(window).await;
    assert_eq!(
        layout.shape(),
        format!("h(v(%{} %{}) %{})", p3.0, p1.0, p2.0)
    );

    // Focus follows the app's click.
    shell.act(TmuxAction::SelectPane { pane: p2 }).await;
    shell
        .wait_for(|shell| {
            shell.notified(
                |n| matches!(n, Notification::WindowPaneChanged { window: w, pane } if *w == window && *pane == p2),
            )
        })
        .await;

    // A name with quotes, a format, a command separator and a variable
    // arrives as typed (tmux itself keeps `$` in names as `\$`).
    let name = "it's #{pane_id}; kill-server \\$HOME";
    shell
        .act(TmuxAction::RenameWindow {
            window,
            name: "it's #{pane_id}; kill-server $HOME".into(),
        })
        .await;
    shell
        .wait_for(|shell| {
            shell.notified(
                |n| matches!(n, Notification::WindowRenamed { window: w, name: got } if *w == window && got == name),
            )
        })
        .await;
    let listed = shell
        .tmux_reply(&format!(
            "display-message -p -t @{} '#{{window_name}}'",
            window.0
        ))
        .await;
    assert_eq!(listed.lines, [name]);
    // A blank name gives naming back to tmux: the window is named after its program again.
    shell
        .act(TmuxAction::RenameWindow {
            window,
            name: String::new(),
        })
        .await;
    shell
        .wait_for(|shell| {
            shell.notified(
                |n| matches!(n, Notification::WindowRenamed { window: w, name } if *w == window && name == "bash"),
            )
        })
        .await;

    // Closing a pane.
    shell.act(TmuxAction::KillPane { pane: p3 }).await;
    let (layout, ..) = shell.settled_layout(window).await;
    assert_eq!(layout.shape(), format!("h(%{} %{})", p1.0, p2.0));

    // Switching to a window and closing one.
    shell.tmux_command("new-window");
    shell
        .wait_for(|shell| shell.windows_added().len() == 2)
        .await;
    let second = shell.windows_added()[1];
    shell.act(TmuxAction::SelectWindow { window }).await;
    shell
        .wait_for(|shell| {
            shell.tmux.iter().rev().find_map(|event| match event {
                TmuxEvent::Control(ControlEvent::Notification(
                    Notification::SessionWindowChanged { window: w, .. },
                )) => Some(*w),
                _ => None,
            }) == Some(window)
        })
        .await;
    shell.act(TmuxAction::KillWindow { window: second }).await;
    shell
        .wait_for(|shell| {
            // Killed, the window leaves the session before it closes.
            shell.notified(|n| matches!(n,
                Notification::WindowClose { window: w } | Notification::UnlinkedWindowClose { window: w }
                if *w == second))
        })
        .await;
    let windows = shell.tmux_reply("list-windows -F '#{window_id}'").await;
    assert_eq!(windows.lines, [format!("@{}", window.0)]);
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}

/// The words made of letters and digits in `text`, escape sequences left out.
fn words(text: &str) -> Vec<String> {
    let mut plain = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.next_if_eq(&'[').is_some() {
                while chars.next_if(|c| !c.is_ascii_alphabetic()).is_some() {}
            }
            chars.next();
            plain.push(' ');
        } else {
            plain.push(c);
        }
    }
    plain
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn panes_of_a_session_that_ran_come_with_what_they_showed() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let session = session_name();
    sshd.run_as_tester(&format!(
        "tmux -f /dev/null new-session -d -s {session} -x 80 -y 20 && \
         tmux send-keys -t {session} 'seq 1 400 | sed s/^/row/' Enter && \
         tmux split-window -t {session} && \
         tmux send-keys -t {session}.1 'echo pane-two-$((6*7))' Enter && \
         sleep 1"
    ));
    let mut shell = Shell::open(&sshd).await;
    shell.type_line(&format!("tmux -CC attach -t {session}"));
    shell
        .wait_for(|shell| {
            shell.in_view() && shell.notified(|n| matches!(n, Notification::SessionChanged { .. }))
        })
        .await;

    let panes = shell.tmux_reply("list-panes -F '#{pane_id}'").await;
    let [first, second] = &panes.lines[..] else {
        panic!("{panes:?}");
    };
    let first = shell.history(pane_id(first)).await;
    // The whole history, not only the screen, and no more than tmux holds.
    let rows = words(&first);
    let start = rows.iter().position(|word| word == "row1").expect(&first);
    let wanted: Vec<_> = (1..=400).map(|n| format!("row{n}")).collect();
    assert_eq!(rows[start..start + 400], wanted[..]);
    assert!(first.starts_with("\x1bc"));
    let second = shell.history(pane_id(second)).await;
    assert!(second.contains("pane-two-42"), "{second:?}");
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn output_while_a_pane_s_history_is_fetched_is_neither_lost_nor_shown_twice() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut shell = Shell::open(&sshd).await;
    let session = session_name();
    shell.type_line(&format!(
        "tmux -CC -f /dev/null new-session -s {session} -x 80 -y 20"
    ));
    shell
        .wait_for(|shell| {
            shell.in_view() && shell.notified(|n| matches!(n, Notification::SessionChanged { .. }))
        })
        .await;
    let pane = shell.tmux_reply("display-message -p '#{pane_id}'").await;
    let pane = pane_id(&pane.lines[0]);
    shell.tmux_command(&format!(
        "send-keys -t %{} -l 'for i in $(seq 1 2000); do echo n$i; done; echo end-$((40+2))'",
        pane.0
    ));
    shell.tmux_command(&format!("send-keys -t %{} Enter", pane.0));
    shell
        .wait_for(|shell| shell.pane_text(pane).contains("n300"))
        .await;

    shell.history(pane).await;
    shell
        .wait_for(|shell| shell.pane_text(pane).contains("end-42"))
        .await;

    // History, then the output after it: every line once, in order.
    let numbers: Vec<_> = words(&shell.pane_text(pane))
        .into_iter()
        .filter(|word| word.starts_with('n') && word[1..].parse::<u32>().is_ok())
        .collect();
    let wanted: Vec<_> = (1..=2000).map(|n| format!("n{n}")).collect();
    assert_eq!(numbers, wanted);
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_drop_leaves_tmux_view_and_the_new_shell_attaches_to_the_same_session_again() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let mut shell = Shell::open(&sshd).await;
    let session = session_name();
    shell.type_line(&format!("tmux -CC -f /dev/null new-session -s {session}"));
    shell.wait_for(|shell| shell.session().is_some()).await;
    shell.tmux_command("new-window");
    shell
        .wait_for(|shell| shell.windows_added().len() == 2)
        .await;
    let listing = "list-windows -F '#{window_id} #{window_layout}'";
    let before = shell.tmux_reply(listing).await.lines;
    let identity = shell.session().cloned().unwrap();

    sshd.drop_connections();
    shell
        .wait_for(|shell| shell.connection == Some(ConnectionState::Connected))
        .await;
    assert!(shell
        .tmux
        .contains(&TmuxEvent::Left(TmuxLeft::ConnectionLost)));
    shell
        .wait_for(|shell| {
            shell.entered() == 2
                && shell.in_view()
                && shell.notified(
                    |n| matches!(n, Notification::SessionChanged { session, .. } if *session == identity.session),
                )
        })
        .await;
    // The same session, the same windows and panes.
    assert_eq!(shell.tmux_reply(listing).await.lines, before);
    assert!(!shell.tmux.contains(&TmuxEvent::NotResumed));
    assert_eq!(
        sshd.run_as_tester(&format!(
            "tmux list-clients -t {session} -F '#{{client_control_mode}}'"
        ))
        .lines()
        .filter(|line| *line == "1")
        .count(),
        1,
        "one control mode client, the one attached again"
    );
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}

/// What tmux says about session `target` on socket `socket`, as the app asks.
fn identity(sshd: &Sshd, socket: &str, target: &str) -> TmuxSession {
    let format = TmuxSession::QUERY
        .trim_start_matches("display-message -p '")
        .trim_end_matches('\'');
    let said = sshd.run_as_tester(&format!(
        "tmux -L {socket} display-message -p -t {target} \"{format}\""
    ));
    TmuxSession::parse(said.trim()).expect(&said)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_that_is_gone_leaves_the_shell_and_says_so() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let socket = session_name();
    sshd.run_as_tester(&format!(
        "tmux -L {socket} -f /dev/null new-session -d -s first"
    ));
    let gone = identity(&sshd, &socket, "first");
    // A new tmux server on the same socket: its first session has the same id.
    sshd.run_as_tester(&format!(
        "tmux -L {socket} kill-server; \
         for try in $(seq 50); do tmux -L {socket} -f /dev/null new-session -d -s second && break; sleep 0.2; done"
    ));
    let other = identity(&sshd, &socket, "second");
    assert_eq!(other.session, gone.session);
    assert_ne!(other, gone);

    let mut shell = Shell::open_with(&sshd, |options| options.tmux_session = Some(gone)).await;
    shell
        .wait_for(|shell| shell.tmux.contains(&TmuxEvent::NotResumed))
        .await;
    assert_eq!(shell.entered(), 0, "{:#?}", shell.tmux);
    shell.wait_for(|shell| shell.text().ends_with('$')).await;
    shell.type_line("echo shell-$((40+2))");
    shell
        .wait_for(|shell| shell.text().contains("shell-42"))
        .await;
    assert_eq!(
        sshd.run_as_tester(&format!("tmux -L {socket} list-clients"))
            .trim(),
        "",
        "attached to no other session"
    );
    sshd.run_as_tester(&format!("tmux -L {socket} kill-server"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restarted_app_attaches_to_the_session_its_tmux_view_showed() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let session = session_name();
    sshd.run_as_tester(&format!("tmux -f /dev/null new-session -d -s {session}"));
    let identity = identity(&sshd, "default", &session);

    let mut shell = Shell::open_with(&sshd, |options| {
        options.tmux_session = Some(identity.clone());
    })
    .await;
    shell
        .wait_for(|shell| {
            shell.in_view()
                && shell.notified(
                    |n| matches!(n, Notification::SessionChanged { name, .. } if *name == session),
                )
        })
        .await;
    sshd.run_as_tester(&format!("tmux kill-session -t {session}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pane_keeping_a_long_history_gives_only_its_newest_part() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let session = session_name();
    sshd.run_as_tester(&format!(
        "echo 'set -g history-limit 200000' > /tmp/{session}.conf && \
         tmux -L {session} -f /tmp/{session}.conf new-session -d -s {session} -x 80 -y 20 && \
         tmux -L {session} send-keys -t {session} 'seq 1 30000 | sed s/^/row/' Enter && \
         while ! tmux -L {session} capture-pane -p -t {session} | grep -q row30000; do sleep 0.2; done"
    ));
    let mut shell = Shell::open(&sshd).await;
    shell.type_line(&format!("tmux -L {session} -CC attach -t {session}"));
    shell
        .wait_for(|shell| {
            shell.in_view() && shell.notified(|n| matches!(n, Notification::SessionChanged { .. }))
        })
        .await;
    let pane = shell.tmux_reply("display-message -p '#{pane_id}'").await;
    let history = shell.history(pane_id(&pane.lines[0])).await;

    let rows: Vec<_> = words(&history)
        .into_iter()
        .filter(|word| word.starts_with("row"))
        .collect();
    let lines = sshastra_core::terminal::tmux::history::HISTORY_LINES as usize;
    assert!(rows.len() <= lines + 20, "{} rows", rows.len());
    assert_eq!(rows.last().map(String::as_str), Some("row30000"));
    assert!(history.len() <= sshastra_core::terminal::tmux::history::HISTORY_BYTES + 64);
    sshd.run_as_tester(&format!(
        "tmux -L {session} kill-server; rm /tmp/{session}.conf"
    ));
}
