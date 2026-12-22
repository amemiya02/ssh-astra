//! Durable Terminals against Docker OpenSSH (ADR 0004): the helper is
//! uploaded and checked, the shell runs under it with Shell integration,
//! logs and directory reports as in any Terminal, servers that refuse
//! `direct-streamlocal` are reached through the exec fallback, a slow screen
//! holds the program back through the helper's flow control, and a dropped
//! Connection or a restarted app attaches to the same shell again with the
//! output it missed (or learns how the shell ended). An In-terminal
//! transfer records no point to go on from while it runs, a dropped
//! Connection interrupts it while the same shell goes on, and replayed
//! output never starts one.
//!
//! Needs the helpers built first (`pnpm helper:build`); without them these
//! tests skip, unless `SSHASTRA_DOCKER_TESTS=require`.

mod support;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use sshastra_core::files::{DiskFs, LocalFs};

use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::durable::{self, DurableId, DurableUnavailable, HelperArch};
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, DurableStatus, HostKeyDecision, HostKeyPrompt, PasswordPrompt,
    Prompter, RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::tmux::{ControlEvent, Notification, TmuxEvent, TmuxLeft};
use sshastra_core::terminal::{
    ConnectionState, DownloadAnswer, InTerminalTransfer, LocalEnd, LoginCommand, MarkerCheck,
    OutputFlow, ShellIntegrationEvent, ShellIntegrationStatus, Terminal, TerminalEvent,
    TerminalOutput, TerminalSize,
};
use support::{Service, Sshd};
use tokio::sync::{mpsc, Mutex};

/// The tests share `~/.sshastra` in each container, and some change it.
static HOME: Mutex<()> = Mutex::const_new(());
/// Tests on the `flaky` server drop every Connection to it.
static FLAKY: Mutex<()> = Mutex::const_new(());

const SIZE: TerminalSize = TerminalSize {
    cols: 100,
    rows: 30,
};
const WAIT: Duration = Duration::from_secs(15);

struct TrustingPrompter;

impl Prompter for TrustingPrompter {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::SaveAndTrust })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(support::PASSWORD)) })
    }
}

/// The Docker server, if Docker runs and the helpers are built.
fn server(service: Service) -> Option<Sshd> {
    if !durable::helper_included() {
        if std::env::var("SSHASTRA_DOCKER_TESTS").as_deref() == Ok("require") {
            panic!("Durable Terminal tests need the helpers: run `pnpm helper:build`");
        }
        eprintln!("skipping Durable Terminal test: run `pnpm helper:build` first");
        return None;
    }
    support::sshd(service)
}

fn host(sshd: &Sshd) -> Host {
    Host {
        id: HostId::from(format!("durable-{}", sshd.port)),
        name: "durable".into(),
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
        durable_terminal: true,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    }
}

/// A Durable Terminal on its own Connection, everything it sent, and the
/// screen that output draws.
struct Durable {
    terminal: RemoteTerminal,
    id: DurableId,
    rx: mpsc::UnboundedReceiver<TerminalEvent>,
    screen: vt100::Parser,
    output: Vec<u8>,
    cwds: Vec<String>,
    integration: Vec<ShellIntegrationEvent>,
    connections: Vec<ConnectionState>,
    gaps: Vec<u64>,
    /// The latest `TerminalEvent::Durable`'s offset and check value.
    from: Option<u64>,
    check: Option<MarkerCheck>,
    replaying: Vec<bool>,
    tmux: Vec<TmuxEvent>,
    exit: Option<Option<u32>>,
    _known_hosts: tempfile::TempDir,
}

impl Durable {
    async fn open(sshd: &Sshd, output: Option<Arc<TerminalOutput>>, flow: OutputFlow) -> Self {
        Self::open_with(sshd, output, flow, DurableId::random(), None).await
    }

    /// Opens Durable Terminal `id`, attaching to it from `resume_from` if
    /// given (as a restarted app does).
    async fn open_with(
        sshd: &Sshd,
        output: Option<Arc<TerminalOutput>>,
        flow: OutputFlow,
        id: DurableId,
        resume_from: Option<u64>,
    ) -> Self {
        Self::open_configured(sshd, output, flow, id, |options| {
            options.resume_from = resume_from;
        })
        .await
    }

    /// Like [`Self::open_with`], with the options `configure` sets. With
    /// `output`, its buffer records the screen (`options.screen`).
    async fn open_configured(
        sshd: &Sshd,
        output: Option<Arc<TerminalOutput>>,
        flow: OutputFlow,
        id: DurableId,
        configure: impl FnOnce(&mut RemoteTerminalOptions),
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
            dir.path().join("known_hosts"),
        )));
        let host = host(sshd);
        let mut options = RemoteTerminalOptions::for_host(&host, true);
        options.durable = Some(id.clone());
        options.flow = flow;
        options.screen = output.as_ref().map(|output| output.buffer());
        configure(&mut options);
        let connect = move || {
            let (manager, host) = (manager.clone(), host.clone());
            async move { manager.connect(&host, Arc::new(TrustingPrompter)).await }
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let sink = move |event| {
            let _ = tx.send(event);
        };
        let terminal = match output {
            Some(output) => {
                RemoteTerminal::open_with(connect, options, SIZE, output.wrap(sink)).await
            }
            None => RemoteTerminal::open_with(connect, options, SIZE, sink).await,
        }
        .unwrap();
        Self {
            terminal,
            id,
            rx,
            screen: vt100::Parser::new(SIZE.rows, SIZE.cols, 0),
            output: Vec::new(),
            cwds: Vec::new(),
            integration: Vec::new(),
            connections: Vec::new(),
            gaps: Vec::new(),
            from: None,
            check: None,
            replaying: Vec::new(),
            tmux: Vec::new(),
            exit: None,
            _known_hosts: dir,
        }
    }

    /// Takes in events until `done` says so; panics after [`WAIT`].
    async fn until(&mut self, what: &str, mut done: impl FnMut(&Self) -> bool) {
        let deadline = Instant::now() + WAIT;
        while !done(self) {
            let left = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Some(TerminalEvent::Output(bytes))) => {
                    self.screen.process(&bytes);
                    self.output.extend_from_slice(&bytes);
                }
                Ok(Some(TerminalEvent::Cwd(path))) => self.cwds.push(path),
                Ok(Some(TerminalEvent::ShellIntegration(event))) => self.integration.push(event),
                Ok(Some(TerminalEvent::Exit { code })) => self.exit = Some(code),
                Ok(Some(TerminalEvent::Connection(state))) => self.connections.push(state),
                Ok(Some(TerminalEvent::OutputGap { missing })) => self.gaps.push(missing),
                Ok(Some(TerminalEvent::Durable { id, from, check })) => {
                    assert_eq!(id, self.id);
                    self.from = Some(from);
                    self.check = check;
                }
                Ok(Some(TerminalEvent::Replaying(replaying))) => self.replaying.push(replaying),
                Ok(Some(TerminalEvent::Tmux(event))) => self.tmux.push(event),
                Ok(Some(TerminalEvent::Health(_))) => {}
                Ok(Some(
                    event @ (TerminalEvent::LoginCommandsStopped { .. }
                    | TerminalEvent::EnvironmentRefused { .. }
                    | TerminalEvent::X11Unavailable(_)),
                )) => {
                    panic!("unexpected {event:?}")
                }
                Ok(None) | Err(_) => panic!("no {what}; output so far: {}", self.text()),
            }
        }
    }

    async fn until_output(&mut self, marker: &str) {
        self.until(marker, |shell| shell.text().contains(marker))
            .await;
    }

    fn type_line(&mut self, line: &str) {
        self.terminal.write(format!("{line}\r").as_bytes()).unwrap();
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.output).into_owned()
    }

    fn assert_durable(&self) {
        assert_eq!(
            self.terminal.durable(),
            Some(&DurableStatus::Durable(self.id.clone()))
        );
    }
}

/// The helper's path in the container's home, for this build's helper.
fn helper_path(sshd: &Sshd) -> String {
    let arch = match sshd.run_as_tester("uname -m").trim() {
        "x86_64" => HelperArch::X86_64,
        _ => HelperArch::Aarch64,
    };
    let sha256 = durable::helper_sha256(arch).expect("helper for the container");
    format!(
        "/home/tester/.sshastra/bin/sshastra-terminal-{}",
        &sha256[..16]
    )
}

fn helper_sha256(sshd: &Sshd) -> String {
    let arch = match sshd.run_as_tester("uname -m").trim() {
        "x86_64" => HelperArch::X86_64,
        _ => HelperArch::Aarch64,
    };
    durable::helper_sha256(arch).unwrap()
}

/// Processes of `tester` whose command line contains `text` (the script
/// splits it, so its own command line never matches).
fn processes(sshd: &Sshd, text: &str) -> String {
    let (first, rest) = text.split_at(1);
    sshd.run_as_tester(&format!(
        r#"for p in /proc/[0-9]*; do
            line=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)
            case "$line" in *"{first}""{rest}"*) echo "$line" ;; esac
        done; true"#
    ))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_durable_terminal_runs_under_the_helper_with_shell_integration_logs_and_cwd() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let logs = tempfile::tempdir().unwrap();
    let output = Arc::new(TerminalOutput::new(
        "durable",
        SIZE,
        Some(logs.path().into()),
        |_, _| {},
    ));
    let mut shell = Durable::open(&sshd, Some(Arc::clone(&output)), OutputFlow::unlimited()).await;
    shell.assert_durable();

    shell
        .until("Shell integration", |shell| {
            shell
                .integration
                .contains(&ShellIntegrationEvent::Availability {
                    status: ShellIntegrationStatus::Available,
                })
        })
        .await;
    shell.type_line("cd /srv/files/docs");
    shell
        .until("directory report", |shell| {
            shell.cwds.last().map(String::as_str) == Some("/srv/files/docs")
        })
        .await;
    // The shell's parent is the helper, not sshd.
    shell.type_line("echo parent-$(cat /proc/$PPID/comm)-$((6*7))");
    shell.until_output("parent-sshastra-termin-42").await;
    let screen = shell.screen.screen().contents();
    assert!(
        !screen.contains("__sshastra"),
        "the injected hook never shows:\n{screen}"
    );

    shell.terminal.close().unwrap();
    shell.until("exit", |shell| shell.exit.is_some()).await;
    // Closing ends the shell on the Host and its helper with it.
    let socket = format!("/home/tester/.sshastra/run/{}.sock", shell.id);
    let deadline = Instant::now() + WAIT;
    while sshd.run_as_tester(&format!("test -e {socket} && echo here || echo gone")) != "gone\n" {
        assert!(Instant::now() < deadline, "the helper kept running");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let log = std::fs::read_dir(logs.path())
        .unwrap()
        .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
        .collect::<String>();
    assert!(log.contains("parent-sshastra-termin-42"), "log: {log}");
    assert!(!log.contains("__sshastra"), "the hook is not logged: {log}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_uploaded_helper_is_the_apps_own_and_a_changed_one_is_replaced() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let path = helper_path(&sshd);
    let expected = helper_sha256(&sshd);
    let on_host = |sshd: &Sshd| {
        sshd.run_as_tester(&format!(
            "sha256sum {path} | cut -d' ' -f1; stat -c %a {path}"
        ))
    };

    // First use uploads it (or finds it) as exactly the app's bytes.
    sshd.run_as_tester(&format!("rm -f {path}"));
    let mut shell = Durable::open(&sshd, None, OutputFlow::unlimited()).await;
    shell.assert_durable();
    shell.type_line("echo first-$((1+1))");
    shell.until_output("first-2").await;
    assert_eq!(on_host(&sshd), format!("{expected}\n700\n"));
    assert_eq!(
        sshd.run_as_tester("stat -c %a ~/.sshastra ~/.sshastra/bin"),
        "700\n700\n"
    );
    shell.terminal.close().unwrap();

    // A changed file is never run: it is replaced on the next Connection.
    sshd.run_as_tester(&format!("printf tampered >> {path}"));
    let mut shell = Durable::open(&sshd, None, OutputFlow::unlimited()).await;
    shell.assert_durable();
    shell.type_line("echo second-$((1+1))");
    shell.until_output("second-2").await;
    assert_eq!(on_host(&sshd), format!("{expected}\n700\n"));
    shell.terminal.close().unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_helper_that_cannot_be_replaced_is_refused_and_the_terminal_is_ordinary() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let path = helper_path(&sshd);
    sshd.run_as_tester(&format!(
        "mkdir -p ~/.sshastra/bin && chmod 700 ~/.sshastra/bin && printf '#!/bin/sh\\necho ran > ~/helper-ran\\n' > {path} \
         && chmod 700 {path} && chmod 500 ~/.sshastra/bin && rm -f ~/helper-ran"
    ));

    let mut shell = Durable::open(&sshd, None, OutputFlow::unlimited()).await;
    assert_eq!(
        shell.terminal.durable(),
        Some(&DurableStatus::Unavailable(
            DurableUnavailable::HelperChanged
        ))
    );
    shell.type_line("echo ordinary-parent-$(cat /proc/$PPID/comm)");
    shell.until_output("ordinary-parent-sshd").await;
    shell.terminal.close().unwrap();
    let ran = sshd.run_as_tester(&format!(
        "test -e ~/helper-ran && echo ran || echo never; chmod 700 ~/.sshastra/bin; rm -f {path}"
    ));
    assert_eq!(ran, "never\n", "the changed file was run");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_streamlocal_forwarding_a_durable_terminal_attaches_through_exec() {
    let Some(sshd) = server(Service::NoStreamLocal) else {
        return;
    };
    let _home = HOME.lock().await;
    let mut shell = Durable::open(&sshd, None, OutputFlow::unlimited()).await;
    shell.assert_durable();
    shell.type_line("echo relayed-parent-$(cat /proc/$PPID/comm)");
    shell.until_output("relayed-parent-sshastra-termin").await;
    let relays = processes(&sshd, &format!("attach {}", shell.id));
    assert!(!relays.is_empty(), "no exec relay for {}", shell.id);

    // Attaching again after a restart takes the same way.
    shell
        .until("the Durable Terminal", |shell| shell.from.is_some())
        .await;
    let (id, from) = (shell.id.clone(), shell.from.unwrap());
    drop(shell);
    let mut shell = Durable::open_with(&sshd, None, OutputFlow::unlimited(), id, Some(from)).await;
    shell
        .until("the replay", |shell| shell.replaying == [true, false])
        .await;
    assert!(shell.text().contains("relayed-parent-sshastra-termin"));
    shell.type_line("exit 7");
    shell.until("exit", |shell| shell.exit.is_some()).await;
    assert_eq!(shell.exit, Some(Some(7)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_screen_holds_the_program_back_through_the_helpers_flow_control() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let flow = OutputFlow::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let dir = tempfile::tempdir().unwrap();
    let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
        dir.path().join("known_hosts"),
    )));
    let target = host(&sshd);
    let mut options = RemoteTerminalOptions::for_host(&target, false);
    options.durable = Some(DurableId::random());
    options.flow = flow.clone();
    let mut terminal = RemoteTerminal::open_with(
        move || {
            let (manager, target) = (manager.clone(), target.clone());
            async move { manager.connect(&target, Arc::new(TrustingPrompter)).await }
        },
        options,
        SIZE,
        {
            let flow = flow.clone();
            move |event| {
                if let TerminalEvent::Output(bytes) = &event {
                    flow.delivered(bytes.len());
                }
                let _ = tx.send(event);
            }
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        terminal.durable(),
        Some(DurableStatus::Durable(_))
    ));

    // More output than the helper's 4 MiB ring, so a byte the helper
    // dropped while the screen was behind would show as a missing line.
    let lines = 1_000_000;
    terminal
        .write(
            format!("stty -echo; echo START-$((1+1)); seq 1 {lines}; echo END-$((1+1))\n")
                .as_bytes(),
        )
        .unwrap();
    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await {
        if let TerminalEvent::Output(bytes) = event {
            seen.extend(bytes);
        }
    }
    assert!(seen.len() > OutputFlow::HIGH_WATER, "{}", seen.len());
    assert!(
        seen.len() <= OutputFlow::HIGH_WATER + 256 * 1024,
        "{}",
        seen.len()
    );
    // The program itself waits: it is still running, blocked on its output.
    assert!(!processes(&sshd, &format!("seq 1 {lines}")).is_empty());

    let mut acknowledged = 0;
    let text = loop {
        flow.acknowledge(seen.len() - acknowledged);
        acknowledged = seen.len();
        let text = String::from_utf8_lossy(&seen).into_owned();
        if text.contains("END-2") {
            break text;
        }
        match tokio::time::timeout(Duration::from_secs(10), rx.recv()).await {
            Ok(Some(TerminalEvent::Output(bytes))) => seen.extend(bytes),
            Ok(Some(_)) => {}
            other => panic!("no output after acknowledging: {other:?}"),
        }
    };
    let start = text.find("START-2").unwrap();
    let numbers: Vec<&str> = text[start..]
        .lines()
        .skip(1)
        .take(lines)
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let expected: Vec<String> = (1..=lines).map(|n| n.to_string()).collect();
    assert!(numbers == expected, "output was lost or reordered");
    terminal.close().unwrap();
}

fn available(shell: &Durable) -> bool {
    shell
        .integration
        .contains(&ShellIntegrationEvent::Availability {
            status: ShellIntegrationStatus::Available,
        })
}

/// A Durable Terminal with Shell integration, ready and announced.
async fn ready(sshd: &Sshd) -> Durable {
    let mut shell = Durable::open(sshd, None, OutputFlow::unlimited()).await;
    shell.assert_durable();
    shell.until("Shell integration", available).await;
    shell
        .until("the Durable Terminal", |shell| shell.from.is_some())
        .await;
    shell
}

/// The shell's pid, which it prints as `pid-<n>-end`.
async fn shell_pid(shell: &mut Durable) -> String {
    shell.type_line("echo pid-$$-end");
    shell
        .until("the shell's pid", |shell| {
            pids(&shell.text()).next().is_some()
        })
        .await;
    pids(&shell.text()).last().unwrap()
}

fn pids(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split("pid-").skip(1).filter_map(|rest| {
        let (digits, _) = rest.split_once("-end")?;
        (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
            .then(|| digits.to_owned())
    })
}

/// Waits until `script` prints `yes` on the server.
async fn until_on_server(sshd: &Sshd, what: &str, script: &str) {
    let deadline = Instant::now() + WAIT;
    while sshd.run_as_tester(script) != "yes\n" {
        assert!(Instant::now() < deadline, "never {what}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_resumed_shell_does_not_run_the_post_login_commands_again() {
    let Some(sshd) = server(Service::Flaky) else {
        return;
    };
    let _flaky = FLAKY.lock().await;
    let mut shell = Durable::open_configured(
        &sshd,
        None,
        OutputFlow::unlimited(),
        DurableId::random(),
        |options| {
            options.post_login_commands = ["one", "two"]
                .into_iter()
                .map(|label| LoginCommand {
                    command: format!("printf 'login-%s\\n' {label}"),
                    delay_ms: 300,
                    wait_for: None,
                })
                .collect();
        },
    )
    .await;
    shell.until_output("login-two").await;

    sshd.drop_connections();
    shell
        .until("the same shell", |shell| {
            shell.connections.last() == Some(&ConnectionState::Resumed)
        })
        .await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    shell.type_line("echo after-$((1+1))");
    shell.until_output("after-2").await;
    let text = shell.text();
    assert_eq!(text.matches("login-one").count(), 1, "{text}");
    assert_eq!(text.matches("login-two").count(), 1, "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_resumes_the_same_shell_with_the_output_it_missed() {
    let Some(sshd) = server(Service::Flaky) else {
        return;
    };
    let _flaky = FLAKY.lock().await;
    let mut shell = ready(&sshd).await;
    let pid = shell_pid(&mut shell).await;

    // A program that keeps printing while the Connection is gone.
    shell
        .type_line("for i in $(seq 1 40); do echo tick-$i; sleep 0.1; done; echo ticks-$((20+20))");
    shell.until_output("tick-3\r\n").await;
    sshd.drop_connections();
    shell.until_output("ticks-40").await;
    assert!(
        matches!(shell.connections[..], [.., ConnectionState::Resumed]),
        "{:?}",
        shell.connections
    );
    assert!(!shell.connections.contains(&ConnectionState::Connected));
    assert!(shell.gaps.is_empty());
    // Every line once, in order: nothing lost or replayed twice.
    let text = shell.text();
    let ticks: Vec<&str> = text
        .lines()
        // Shell integration's command marker may precede the first line.
        .map(|line| line.trim_end_matches('\r').rsplit('\x07').next().unwrap())
        .filter(|line| line.starts_with("tick-"))
        .collect();
    let expected: Vec<String> = (1..=40).map(|n| format!("tick-{n}")).collect();
    assert_eq!(ticks, expected);
    assert!(shell.screen.screen().contents().contains("ticks-40"));

    // The same shell, nothing typed into it again, Shell integration still on.
    assert_eq!(shell_pid(&mut shell).await, pid);
    assert!(!shell.screen.screen().contents().contains("__sshastra"));
    shell.integration.clear();
    shell.type_line("cd /srv/files/docs");
    shell
        .until("directory report", |shell| {
            shell.cwds.last().map(String::as_str) == Some("/srv/files/docs")
        })
        .await;
    // Its hook's markers still carry the check value the Terminal knows.
    assert!(shell
        .integration
        .contains(&ShellIntegrationEvent::CommandStart {
            command_line: Some("cd /srv/files/docs".into()),
            trusted: true,
        }));

    // A shell that ends while the Connection is away ends the Terminal with
    // its code; no new shell takes its place.
    shell.type_line("sleep 0.5; exit 5");
    shell.until_output("exit 5").await;
    sshd.drop_connections();
    shell.until("exit", |shell| shell.exit.is_some()).await;
    assert_eq!(shell.exit, Some(Some(5)));
    assert!(!shell.connections.contains(&ConnectionState::Connected));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restarted_app_attaches_again_and_replays_what_happened_while_it_was_away() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let mut first = ready(&sshd).await;
    let pid = shell_pid(&mut first).await;
    first.type_line("sleep 2; echo while-away-$((6*7))");
    first.until_output("while-away-$((6*7))").await;
    let (id, from) = (first.id.clone(), first.from.unwrap());
    // Replay starts after the hidden Shell integration startup.
    assert!(from > 0);
    // The app quits: dropping the Terminal leaves the shell running.
    drop(first);
    tokio::time::sleep(Duration::from_secs(3)).await;

    let mut second = Durable::open_with(&sshd, None, OutputFlow::unlimited(), id, Some(from)).await;
    second.assert_durable();
    second
        .until("the replay", |shell| shell.replaying == [true, false])
        .await;
    let replayed = second.text();
    assert!(replayed.contains("while-away-42"), "{replayed}");
    assert!(replayed.contains(&format!("pid-{pid}-end")), "{replayed}");
    assert_eq!(second.from, Some(from));
    assert!(
        available(&second),
        "Shell integration comes back from the replay"
    );
    assert!(!second.screen.screen().contents().contains("__sshastra"));
    assert!(second.connections.is_empty());

    assert_eq!(shell_pid(&mut second).await, pid);
    second.terminal.close().unwrap();
    second.until("exit", |shell| shell.exit.is_some()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restarted_app_goes_on_right_after_a_saved_screen() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let output = Arc::new(TerminalOutput::new("durable", SIZE, None, |_, _| {}));
    let mut first = Durable::open_configured(
        &sshd,
        Some(output.clone()),
        OutputFlow::unlimited(),
        DurableId::random(),
        |_| {},
    )
    .await;
    first.until("Shell integration", available).await;
    let pid = shell_pid(&mut first).await;
    first
        .until("the next prompt", |shell| {
            shell
                .text()
                .rsplit("-end")
                .next()
                .is_some_and(|rest| rest.contains("$ "))
        })
        .await;
    // The screen is idle and has shown everything: saved here.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let saved_at = output.buffer().end();
    let resume = first
        .terminal
        .resume_at(saved_at)
        .expect("a point to go on from");
    assert_eq!(resume.id, first.id);
    assert!(resume.integrated);
    first.type_line("sleep 2; echo after-save-$((6*7))");
    first.until_output("after-save-$((6*7))").await;
    let id = first.id.clone();
    let check = first.check.clone();
    assert!(check.is_some(), "the hook's check value is announced");
    drop(first);
    tokio::time::sleep(Duration::from_secs(3)).await;

    let mut second =
        Durable::open_configured(&sshd, None, OutputFlow::unlimited(), id, |options| {
            options.resume_from = Some(resume.from);
            options.resume_integrated = Some(resume.integrated);
            options.resume_check = check.clone();
        })
        .await;
    second.assert_durable();
    second
        .until("the replay", |shell| shell.replaying == [true, false])
        .await;
    let replayed = second.text();
    // Only what came after the saved screen, starting with the command typed there.
    assert!(
        replayed.contains("sleep 2; echo after-save"),
        "{replayed:?}"
    );
    assert!(replayed.contains("after-save-42"), "{replayed}");
    assert!(!replayed.contains("pid-"), "{replayed}");
    // Its markers are read at once, with the check value kept from before:
    // the replayed command and prompt are reported.
    assert!(
        second.integration.iter().any(|event| matches!(
            event,
            ShellIntegrationEvent::CommandStart { command_line: Some(line), trusted: true } if line.starts_with("sleep 2")
        )),
        "{:?}",
        second.integration
    );
    assert_eq!(shell_pid(&mut second).await, pid);
    second.terminal.close().unwrap();
    second.until("exit", |shell| shell.exit.is_some()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_durable_terminal_that_ended_reports_how_instead_of_starting_a_new_shell() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let run = "/home/tester/.sshastra/run";

    // Its shell exits while the app is away: the restarted app shows the code.
    let mut first = ready(&sshd).await;
    first.type_line("sleep 1; exit 7");
    first.until_output("exit 7").await;
    let (id, from) = (first.id.clone(), first.from.unwrap());
    drop(first);
    until_on_server(
        &sshd,
        "recorded the exit",
        &format!("test -e {run}/{id}.exit && ! test -e {run}/{id}.sock && echo yes; true"),
    )
    .await;
    let mut second =
        Durable::open_with(&sshd, None, OutputFlow::unlimited(), id.clone(), Some(from)).await;
    second.until("exit", |shell| shell.exit.is_some()).await;
    assert_eq!(second.exit, Some(Some(7)));
    assert!(
        second.output.is_empty(),
        "a new shell started: {}",
        second.text()
    );
    assert_eq!(
        sshd.run_as_tester(&format!(
            "test -e {run}/{id}.exit && echo left || echo read"
        )),
        "read\n"
    );

    // Its helper is killed (as when the Host restarts): the Terminal ends
    // with no code once it finds the socket dead, and removes it.
    let mut third = ready(&sshd).await;
    let id = third.id.clone();
    sshd.run_as_tester(&format!(
        r#"for p in /proc/[0-9]*; do
            case "$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)" in
                *"s""tart {id}"*) kill -9 "${{p#/proc/}}" ;;
            esac
        done; true"#
    ));
    third.until("exit", |shell| shell.exit.is_some()).await;
    assert_eq!(third.exit, Some(None));
    assert!(!third
        .connections
        .iter()
        .any(|state| matches!(state, ConnectionState::Connected | ConnectionState::Resumed)));
    assert_eq!(
        sshd.run_as_tester(&format!(
            "test -e {run}/{id}.sock && echo left || echo removed"
        )),
        "removed\n"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn output_the_helper_dropped_while_the_app_was_away_is_reported_missing() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let mut first = ready(&sshd).await;
    // More than the helper's 4 MiB ring, printed while nobody is attached.
    first.type_line("head -c 6000000 /dev/zero | tr '\\0' x; echo; echo done-$((1+1))");
    first.until_output("xxxxxxxx").await;
    let (id, from) = (first.id.clone(), first.from.unwrap());
    drop(first);
    let deadline = Instant::now() + WAIT;
    while !processes(&sshd, "head -c 6000000").is_empty() {
        assert!(Instant::now() < deadline, "the output never ended");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let mut second = Durable::open_with(&sshd, None, OutputFlow::unlimited(), id, Some(from)).await;
    second.until_output("done-2").await;
    assert_eq!(second.gaps.len(), 1, "{:?}", second.gaps);
    // The ring held 4 MiB; at least the rest of the 6 MB was missing.
    assert!(
        second.gaps[0] >= 6_000_000 - 4 * 1024 * 1024,
        "{:?}",
        second.gaps
    );
    second.terminal.close().unwrap();
    second.until("exit", |shell| shell.exit.is_some()).await;
}

/// A Connection of the app's own to the `ssh` server, for listing and
/// managing Durable Terminals there.
async fn app_connection(sshd: &Sshd) -> (tempfile::TempDir, Arc<sshastra_core::ssh::Connection>) {
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")));
    let connection = manager
        .connect(&host(sshd), Arc::new(TrustingPrompter))
        .await
        .unwrap();
    (dir, connection)
}

/// Waits until no process of `tester` has `text` in its command line.
async fn until_no_process(sshd: &Sshd, text: &str) {
    let deadline = Instant::now() + WAIT;
    loop {
        let left = processes(sshd, text);
        if left.is_empty() {
            return;
        }
        assert!(Instant::now() < deadline, "still running: {left}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn running_durable_terminals_are_listed_attached_to_again_and_ended() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    // One left running when its tab closed, one still open in a tab.
    let mut kept = ready(&sshd).await;
    let kept_pid = shell_pid(&mut kept).await;
    kept.type_line("echo left-running-$((3*4))");
    kept.until_output("left-running-12").await;
    let kept_id = kept.id.clone();
    drop(kept);
    let mut open = ready(&sshd).await;
    let open_pid = shell_pid(&mut open).await;
    let open_id = open.id.clone();

    let (_dir, connection) = app_connection(&sshd).await;
    let listed = durable::list(&connection).await.unwrap();
    let find = |id: &DurableId| listed.iter().find(|running| &running.id == id).cloned();
    let detached = find(&kept_id).expect("the detached one is listed");
    assert_eq!(detached.pid.to_string(), kept_pid);
    assert!(!detached.attached);
    let attached = find(&open_id).expect("the one open in a tab is listed");
    assert_eq!(attached.pid.to_string(), open_pid);
    assert!(attached.attached);
    assert!(
        attached.started_at > 1_600_000_000_000,
        "{}",
        attached.started_at
    );
    // Listing takes nothing over.
    open.type_line("echo still-mine");
    open.until_output("still-mine\r\n").await;

    // Attaching from the list replays what it holds, without the hidden
    // Shell integration startup.
    let mut again = Durable::open_with(
        &sshd,
        None,
        OutputFlow::unlimited(),
        kept_id.clone(),
        Some(0),
    )
    .await;
    again.assert_durable();
    again
        .until("the replay", |shell| shell.replaying == [true, false])
        .await;
    assert!(again.text().contains("left-running-12"), "{}", again.text());
    assert!(
        !again.screen.screen().contents().contains("__sshastra"),
        "{}",
        again.screen.screen().contents()
    );
    assert!(available(&again));
    assert_eq!(shell_pid(&mut again).await, kept_pid);
    drop(again);

    // Ending one from the list ends its shell; its tab learns it ended.
    durable::end(&connection, &open_id).await.unwrap();
    open.until("exit", |shell| shell.exit.is_some()).await;
    until_no_process(&sshd, &format!("start {open_id}")).await;
    let listed = durable::list(&connection).await.unwrap();
    assert!(!listed.iter().any(|running| running.id == open_id));
    assert!(listed.iter().any(|running| running.id == kept_id));
    // Ending one that already ended is no error.
    durable::end(&connection, &open_id).await.unwrap();

    durable::end(&connection, &kept_id).await.unwrap();
    until_no_process(&sshd, &format!("start {kept_id}")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn clearing_app_files_ends_every_durable_terminal_and_leaves_nothing_on_the_host() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let detached = ready(&sshd).await;
    let detached_id = detached.id.clone();
    drop(detached);
    let mut open = ready(&sshd).await;

    let (_dir, connection) = app_connection(&sshd).await;
    let files = durable::host_files(&connection).await.unwrap();
    assert_eq!(files.dir, "/home/tester/.sshastra");
    let helper = helper_path(&sshd);
    let name = helper.strip_prefix("/home/tester/.sshastra/").unwrap();
    let size: u64 = sshd
        .run_as_tester(&format!("wc -c < {helper}"))
        .trim()
        .parse()
        .unwrap();
    assert!(
        files
            .files
            .iter()
            .any(|file| file.path == name && file.size == size),
        "{:?}",
        files.files
    );
    for id in [&detached_id, &open.id] {
        assert!(
            files.terminals.iter().any(|running| &running.id == id),
            "{id} is not listed"
        );
    }

    durable::clear(&connection).await.unwrap();
    open.until("exit", |shell| shell.exit.is_some()).await;
    assert_eq!(
        sshd.run_as_tester("test -e /home/tester/.sshastra && echo left || echo gone"),
        "gone\n"
    );
    until_no_process(&sshd, "sshastra-terminal").await;
    let files = durable::host_files(&connection).await.unwrap();
    assert!(files.files.is_empty() && files.terminals.is_empty());

    // The same Connection uploads the helper again for the next one.
    let mut options = RemoteTerminalOptions::for_host(&host(&sshd), false);
    options.durable = Some(DurableId::random());
    let reuse = Arc::clone(&connection);
    let mut terminal = RemoteTerminal::open_with(
        move || {
            let connection = Arc::clone(&reuse);
            async move { Ok(connection) }
        },
        options,
        SIZE,
        |_| {},
    )
    .await
    .unwrap();
    assert!(
        matches!(terminal.durable(), Some(DurableStatus::Durable(_))),
        "{:?}",
        terminal.durable()
    );
    assert_eq!(durable::list(&connection).await.unwrap().len(), 1);
    terminal.close().unwrap();
    until_no_process(&sshd, "sshastra-terminal").await;
}

/// In-terminal downloads go to one folder; counts how often it was asked.
struct SaveTo {
    folder: PathBuf,
    /// How often a download was offered (and accepted).
    offered: AtomicUsize,
    asked: AtomicUsize,
}

impl SaveTo {
    fn new(folder: &Path) -> Arc<Self> {
        Arc::new(Self {
            folder: folder.to_owned(),
            offered: AtomicUsize::new(0),
            asked: AtomicUsize::new(0),
        })
    }
}

impl LocalEnd for SaveTo {
    fn fs(&self) -> Arc<dyn LocalFs> {
        Arc::new(DiskFs)
    }

    fn accept_download(&self) -> BoxFuture<'static, DownloadAnswer> {
        self.offered.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { DownloadAnswer::Accept })
    }

    fn download_directory(&self) -> BoxFuture<'static, Option<PathBuf>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let folder = self.folder.clone();
        Box::pin(async move { Some(folder) })
    }
}

/// A random file of `megabytes` on the server, in a scratch folder of its
/// own; returns its path.
fn big_remote_file(sshd: &Sshd, megabytes: u32) -> String {
    let dir = format!("/home/tester/itt-{}", uuid::Uuid::new_v4().simple());
    sshd.run_as_tester(&format!(
        "set -e; mkdir -p {dir}; head -c {megabytes}000000 /dev/urandom > {dir}/big.bin"
    ));
    format!("{dir}/big.bin")
}

fn entries(folder: &Path) -> Vec<String> {
    std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect()
}

fn transferring(shell: &Durable) -> bool {
    let screen = shell.screen.screen().contents();
    screen.contains("big.bin") && screen.contains('%')
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transfer_records_no_point_to_go_on_from_until_it_ends() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let big = big_remote_file(&sshd, 100);
    let folder = tempfile::tempdir().unwrap();
    let end = SaveTo::new(folder.path());
    let output = Arc::new(TerminalOutput::new("durable", SIZE, None, |_, _| {}));
    let mut shell = Durable::open_configured(
        &sshd,
        Some(output.clone()),
        OutputFlow::unlimited(),
        DurableId::random(),
        |options| options.in_terminal_transfer = InTerminalTransfer::new(end.clone()),
    )
    .await;
    shell.until("Shell integration", available).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(shell.terminal.resume_at(output.buffer().end()).is_some());

    shell.type_line(&format!("tsz {big}"));
    shell.until("the transfer", transferring).await;
    // The screen shows progress made of no output the Host keeps: a
    // restarted app could not go on from it.
    assert!(shell.terminal.resume_at(output.buffer().end()).is_none());
    shell.terminal.write(b"\x03").unwrap();
    shell.until_output("Stopped").await;
    shell.type_line("echo after-$((40+2))");
    shell.until_output("after-42").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(shell.terminal.resume_at(output.buffer().end()).is_some());
    assert_eq!(end.asked.load(Ordering::SeqCst), 1);
    assert!(entries(folder.path()).is_empty());
    shell.terminal.close().unwrap();
    shell.until("exit", |shell| shell.exit.is_some()).await;
    sshd.run_as_tester(&format!("rm -rf {}", big.trim_end_matches("/big.bin")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_interrupts_a_transfer_and_the_same_shell_goes_on() {
    let Some(sshd) = server(Service::Flaky) else {
        return;
    };
    let _flaky = FLAKY.lock().await;
    let big = big_remote_file(&sshd, 200);
    let folder = tempfile::tempdir().unwrap();
    let end = SaveTo::new(folder.path());
    let mut shell = Durable::open_configured(
        &sshd,
        None,
        OutputFlow::unlimited(),
        DurableId::random(),
        |options| options.in_terminal_transfer = InTerminalTransfer::new(end.clone()),
    )
    .await;
    shell.until("Shell integration", available).await;
    shell
        .until("the Durable Terminal", |shell| shell.from.is_some())
        .await;
    let pid = shell_pid(&mut shell).await;

    shell.type_line(&format!("tsz {big}"));
    shell.until("the transfer", transferring).await;
    sshd.drop_connections();
    shell.until_output("Interrupted").await;
    assert!(
        matches!(shell.connections[..], [.., ConnectionState::Resumed]),
        "{:?}",
        shell.connections
    );
    assert!(!shell.connections.contains(&ConnectionState::Connected));
    assert_eq!(shell_pid(&mut shell).await, pid);
    assert!(entries(folder.path()).is_empty());
    let text = shell.text();
    assert!(!text.contains("#DATA:"), "the protocol reached the screen");
    shell.terminal.close().unwrap();
    shell.until("exit", |shell| shell.exit.is_some()).await;
    sshd.run_as_tester(&format!("rm -rf {}", big.trim_end_matches("/big.bin")));
}

#[tokio::test(flavor = "multi_thread")]
async fn replayed_output_never_starts_a_transfer() {
    let Some(sshd) = server(Service::Ssh) else {
        return;
    };
    let _home = HOME.lock().await;
    let mut first = ready(&sshd).await;
    // A trigger line printed while the app is away (the typed line itself
    // does not hold one).
    first.type_line(
        r"sleep 2; printf '\033[s::TRZSZ:%s:S:1.2.0:1764380000000:0\r\n' TRANSFER; echo away-$((6*7))",
    );
    first.until_output("TRANSFER; echo").await;
    let (id, from) = (first.id.clone(), first.from.unwrap());
    drop(first);
    tokio::time::sleep(Duration::from_secs(3)).await;

    let folder = tempfile::tempdir().unwrap();
    let end = SaveTo::new(folder.path());
    let mut second =
        Durable::open_configured(&sshd, None, OutputFlow::unlimited(), id, |options| {
            options.resume_from = Some(from);
            options.in_terminal_transfer = InTerminalTransfer::new(end.clone());
        })
        .await;
    second
        .until("the replay", |shell| shell.replaying == [true, false])
        .await;
    let replayed = second.text();
    assert!(replayed.contains("::TRZSZ:TRANSFER:S:1.2.0"), "{replayed}");
    assert!(replayed.contains("away-42"), "{replayed}");
    second.type_line("echo after-$((40+2))");
    second.until_output("after-42").await;
    // Nor is the user asked to accept one.
    assert_eq!(end.offered.load(Ordering::SeqCst), 0);
    assert_eq!(end.asked.load(Ordering::SeqCst), 0);
    second.terminal.close().unwrap();
    second.until("exit", |shell| shell.exit.is_some()).await;
}

fn in_tmux_view(shell: &Durable) -> bool {
    shell.tmux.iter().fold(false, |in_view, event| match event {
        TmuxEvent::Entered => true,
        TmuxEvent::Left(_) => false,
        _ => in_view,
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn tmux_view_goes_on_after_a_dropped_connection_with_the_same_shell() {
    let Some(sshd) = server(Service::Flaky) else {
        return;
    };
    let _flaky = FLAKY.lock().await;
    let mut shell = ready(&sshd).await;
    let session = format!("dt{}", &DurableId::random().to_string()[..6]);
    shell.type_line(&format!("tmux -CC -f /dev/null new-session -s {session}"));
    shell
        .until("tmux view", |shell| {
            in_tmux_view(shell)
                && shell.tmux.iter().any(|event| {
                    matches!(
                        event,
                        TmuxEvent::Control(ControlEvent::Notification(
                            Notification::SessionChanged { .. }
                        ))
                    )
                })
        })
        .await;

    sshd.drop_connections();
    shell
        .until("the same shell", |shell| {
            shell.connections.last() == Some(&ConnectionState::Resumed)
        })
        .await;
    // The tmux client still runs in the shell: tmux view goes on.
    assert!(in_tmux_view(&shell), "{:?}", shell.tmux);
    let added = |shell: &Durable| {
        shell
            .tmux
            .iter()
            .filter(|event| {
                matches!(
                    event,
                    TmuxEvent::Control(ControlEvent::Notification(Notification::WindowAdd { .. }))
                )
            })
            .count()
    };
    let before = added(&shell);
    drop(shell.terminal.tmux_command("new-window").unwrap());
    shell
        .until("a new window", |shell| added(shell) > before)
        .await;

    drop(shell.terminal.tmux_command("kill-session").unwrap());
    shell
        .until("leaving tmux view", |shell| !in_tmux_view(shell))
        .await;
    assert!(matches!(
        shell.tmux.last(),
        Some(TmuxEvent::Left(TmuxLeft::Exited { .. }))
    ));
    shell.type_line("echo after-$((40+2))");
    shell.until_output("after-42").await;
    assert!(!shell.text().contains("%window-add"));
    shell.terminal.close().unwrap();
    shell.until("exit", |shell| shell.exit.is_some()).await;
}
