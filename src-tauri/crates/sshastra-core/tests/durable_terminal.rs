//! Durable Terminals against Docker OpenSSH (ADR 0004): the helper is
//! uploaded and checked, the shell runs under it with Shell integration,
//! logs and directory reports as in any Terminal, servers that refuse
//! `direct-streamlocal` are reached through the exec fallback, and a slow
//! screen holds the program back through the helper's flow control.
//!
//! Needs the helpers built first (`pnpm helper:build`); without them these
//! tests skip, unless `SSHASTRA_DOCKER_TESTS=require`.

mod support;

use std::sync::Arc;
use std::time::{Duration, Instant};

use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::durable::{self, DurableId, DurableUnavailable, HelperArch};
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, DurableStatus, HostKeyDecision, HostKeyPrompt, PasswordPrompt,
    Prompter, RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::{
    OutputFlow, ShellIntegrationEvent, ShellIntegrationStatus, Terminal, TerminalEvent,
    TerminalOutput, TerminalSize,
};
use support::{Service, Sshd};
use tokio::sync::{mpsc, Mutex};

/// The tests share `~/.sshastra` in each container, and some change it.
static HOME: Mutex<()> = Mutex::const_new(());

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
        durable_terminal: true,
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
    exit: Option<Option<u32>>,
    _known_hosts: tempfile::TempDir,
}

impl Durable {
    async fn open(sshd: &Sshd, output: Option<Arc<TerminalOutput>>, flow: OutputFlow) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
            dir.path().join("known_hosts"),
        )));
        let host = host(sshd);
        let id = DurableId::random();
        let mut options = RemoteTerminalOptions::for_host(&host, true);
        options.durable = Some(id.clone());
        options.flow = flow;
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
                Ok(Some(TerminalEvent::Connection(state))) => panic!("unexpected {state:?}"),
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
        Some(logs.path().to_owned()),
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
