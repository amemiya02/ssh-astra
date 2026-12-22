//! A remote Terminal survives its Connection dropping: it reports the drop,
//! reconnects in the background (a few times, backing off), and carries on
//! with a new shell. A transfer over a dropped Connection keeps its original.
//! These tests share the `flaky` sshd in Docker and take turns disrupting it.

mod support;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use sshastra_core::files::{
    remove_tree, ConflictAnswer, DiskFs, FsError, OpenRemote, RemoteFs, Transfer, TransferQueue,
    TransferState,
};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectError, ConnectProgress, ConnectStage, ConnectionHealth, ConnectionManager,
    ExecError, ExecLimits, HeldConnections, HostKeyDecision, HostKeyPrompt, PasswordPrompt,
    ProgressStatus, Prompter, ReconnectPolicy, RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::{
    ConnectionState, ShellIntegrationEvent, Terminal, TerminalEvent, TerminalRegistry, TerminalSize,
};
use support::{Service, Sshd};
use tokio::sync::{mpsc, Mutex};

static SERVER: Mutex<()> = Mutex::const_new(());

const SIZE: TerminalSize = TerminalSize { cols: 80, rows: 24 };

/// The most any one step may take. Waits end as soon as the event arrives;
/// the bound is generous so a busy Docker host does not fail a test.
const EVENT_WAIT: Duration = Duration::from_secs(60);

/// Quick retries, so a test that waits for all of them stays short.
const POLICY: ReconnectPolicy = ReconnectPolicy {
    attempts: 3,
    first_delay: Duration::from_millis(300),
};

#[derive(Default)]
struct TrustingPrompter {
    progress: StdMutex<Vec<ConnectProgress>>,
    key_prompts: AtomicUsize,
    wrong_password: AtomicBool,
}

impl Prompter for TrustingPrompter {
    fn progress(&self, progress: ConnectProgress) {
        self.progress.lock().unwrap().push(progress);
    }

    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        self.key_prompts.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { HostKeyDecision::TrustForRun })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        let password = if self.wrong_password.load(Ordering::SeqCst) {
            "definitely not the fixture password"
        } else {
            support::PASSWORD
        };
        Box::pin(async move { Some(Secret::new(password)) })
    }
}

struct Fixture {
    sshd: Sshd,
    manager: Arc<ConnectionManager>,
    host: Host,
    prompts: Arc<TrustingPrompter>,
    /// While set, connecting fails as if the server were unreachable.
    down: Arc<AtomicBool>,
    /// How many times a Terminal has tried to connect.
    connects: Arc<AtomicUsize>,
    _known_hosts: tempfile::TempDir,
}

impl Fixture {
    fn new(sshd: Sshd) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let host = Host {
            id: HostId::from("flaky".to_owned()),
            name: "flaky sshd".into(),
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
        };
        Self {
            manager: Arc::new(ConnectionManager::new(KnownHosts::new(
                dir.path().join("known_hosts"),
            ))),
            sshd,
            host,
            prompts: Arc::default(),
            down: Arc::default(),
            connects: Arc::default(),
            _known_hosts: dir,
        }
    }

    async fn open(&self) -> (RemoteTerminal, Events) {
        self.open_with(false).await
    }

    async fn open_with(&self, shell_integration: bool) -> (RemoteTerminal, Events) {
        let (manager, host, down, prompts) = (
            self.manager.clone(),
            self.host.clone(),
            self.down.clone(),
            self.prompts.clone(),
        );
        let connects = self.connects.clone();
        let connect = move || {
            let (manager, host, down, prompts) =
                (manager.clone(), host.clone(), down.clone(), prompts.clone());
            connects.fetch_add(1, Ordering::SeqCst);
            async move {
                if down.load(Ordering::SeqCst) {
                    return Err(ConnectError::Unreachable("the test took it down".into()));
                }
                manager.connect(&host, prompts).await
            }
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let options = RemoteTerminalOptions {
            reconnect: POLICY,
            shell_integration,
            ..RemoteTerminalOptions::default()
        };
        let terminal = RemoteTerminal::open_with_progress(
            connect,
            options,
            SIZE,
            move |e| {
                let _ = tx.send(e);
            },
            self.host.clone(),
            self.prompts.clone(),
        )
        .await
        .unwrap();
        (terminal, Events { rx })
    }
}

struct Events {
    rx: mpsc::UnboundedReceiver<TerminalEvent>,
}

impl Events {
    async fn next(&mut self, within: Duration) -> TerminalEvent {
        tokio::time::timeout(within, self.rx.recv())
            .await
            .expect("no Terminal event in time")
            .expect("the Terminal's events ended")
    }

    /// The next Connection state, skipping output; fails on `Exit`.
    async fn state(&mut self, within: Duration) -> ConnectionState {
        loop {
            match self.next(within).await {
                TerminalEvent::Output(_)
                | TerminalEvent::Cwd(_)
                | TerminalEvent::Health(_)
                | TerminalEvent::ShellIntegration(_) => {}
                TerminalEvent::Connection(state) => return state,
                exit @ TerminalEvent::Exit { .. } => panic!("the Terminal ended: {exit:?}"),
                other => panic!("an ordinary Terminal sent {other:?}"),
            }
        }
    }

    /// The next directory the shell reports, skipping output.
    async fn cwd(&mut self, within: Duration) -> String {
        loop {
            match self.next(within).await {
                TerminalEvent::Output(_)
                | TerminalEvent::ShellIntegration(_)
                | TerminalEvent::Health(_) => {}
                TerminalEvent::Cwd(path) => return path,
                other => panic!("unexpected {other:?} while waiting for a directory report"),
            }
        }
    }

    async fn marker(&mut self) -> ShellIntegrationEvent {
        let deadline = Instant::now() + EVENT_WAIT;
        loop {
            match self
                .next(deadline.saturating_duration_since(Instant::now()))
                .await
            {
                TerminalEvent::ShellIntegration(ShellIntegrationEvent::Availability { .. })
                | TerminalEvent::Output(_)
                | TerminalEvent::Health(_)
                | TerminalEvent::Cwd(_) => {}
                TerminalEvent::ShellIntegration(marker) => return marker,
                other => panic!("unexpected {other:?} while waiting for a shell marker"),
            }
        }
    }

    /// The next Connection health `wanted` accepts, skipping output and
    /// other health changes; fails on a Connection change or `Exit`.
    async fn health(
        &mut self,
        within: Duration,
        wanted: impl Fn(ConnectionHealth) -> bool,
    ) -> ConnectionHealth {
        let deadline = Instant::now() + within;
        loop {
            match self
                .next(deadline.saturating_duration_since(Instant::now()))
                .await
            {
                TerminalEvent::Health(health) if wanted(health) => return health,
                TerminalEvent::Output(_)
                | TerminalEvent::Cwd(_)
                | TerminalEvent::ShellIntegration(_)
                | TerminalEvent::Health(_) => {}
                other => panic!("unexpected {other:?} while waiting for a health change"),
            }
        }
    }

    /// Runs `echo` in the shell and returns the shell's process id.
    async fn shell_pid(&mut self, terminal: &mut RemoteTerminal) -> String {
        terminal.write(b"echo \"pid-$$-end\"\n").unwrap();
        let mut seen = String::new();
        let deadline = Instant::now() + EVENT_WAIT;
        loop {
            // The typed command echoes back as `pid-$$-end`; the answer has digits.
            if let Some(pid) = seen
                .split("pid-")
                .filter_map(|s| s.split_once("-end").map(|(pid, _)| pid))
                .find(|pid| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()))
            {
                return pid.to_owned();
            }
            match self.next(deadline - Instant::now()).await {
                TerminalEvent::Output(bytes) => seen.push_str(&String::from_utf8_lossy(&bytes)),
                TerminalEvent::Cwd(_)
                | TerminalEvent::ShellIntegration(_)
                | TerminalEvent::Health(_) => {}
                other => panic!("unexpected {other:?} while waiting for the shell; saw {seen:?}"),
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_reconnects_and_the_terminal_gets_a_new_shell() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (mut terminal, mut events) = fx.open().await;
    let before = events.shell_pid(&mut terminal).await;
    fx.prompts.progress.lock().unwrap().clear();

    fx.sshd.drop_connections();

    assert_eq!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting {
            attempt: 1,
            attempts: 3
        }
    );
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
    let shell_progress: Vec<_> = fx
        .prompts
        .progress
        .lock()
        .unwrap()
        .iter()
        .filter(|step| step.host_id == fx.host.id && step.stage == ConnectStage::Shell)
        .map(|step| step.status)
        .collect();
    assert_eq!(
        shell_progress,
        [ProgressStatus::Running, ProgressStatus::Succeeded]
    );
    let after = events.shell_pid(&mut terminal).await;
    assert_ne!(before, after, "the Terminal runs a new shell");
    assert_eq!(fx.prompts.key_prompts.load(Ordering::SeqCst), 1);
    assert!(!fx._known_hosts.path().join("known_hosts").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn after_the_retries_fail_only_a_manual_reconnect_brings_it_back() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;

    fx.down.store(true, Ordering::SeqCst);
    fx.sshd.drop_connections();

    for attempt in 1..=3 {
        assert_eq!(
            events.state(EVENT_WAIT).await,
            ConnectionState::Reconnecting {
                attempt,
                attempts: 3
            }
        );
    }
    let ConnectionState::Disconnected {
        reason,
        report_reconnect_failure,
        ..
    } = events.state(EVENT_WAIT).await
    else {
        panic!("expected Disconnected after the last retry");
    };
    assert!(reason.contains("the test took it down"), "{reason}");
    assert!(report_reconnect_failure);
    // The first connect and three retries, then it stops trying by itself:
    // the next event (below) is the manual reconnect's first try, not a
    // fourth automatic one.
    assert_eq!(fx.connects.load(Ordering::SeqCst), 4);

    fx.down.store(false, Ordering::SeqCst);
    terminal.reconnect().unwrap();
    assert_eq!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting {
            attempt: 1,
            attempts: 1
        }
    );
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
    assert_eq!(fx.connects.load(Ordering::SeqCst), 5);
    events.shell_pid(&mut terminal).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_the_user_disconnects_waits_for_a_reconnect_request() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;
    // The Terminal's shared Connection.
    let connection = fx
        .manager
        .connect(&fx.host, fx.prompts.clone())
        .await
        .unwrap();
    connection.disconnect_now().await;
    drop(connection);

    let ConnectionState::Disconnected {
        kind,
        report_reconnect_failure,
        ..
    } = events.state(EVENT_WAIT).await
    else {
        panic!("expected Disconnected without a retry");
    };
    assert_eq!(kind, Some("userDisconnected"));
    assert!(!report_reconnect_failure);
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(fx.connects.load(Ordering::SeqCst), 1, "no automatic try");
    terminal.reconnect_disconnected();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(fx.connects.load(Ordering::SeqCst), 1, "no try on focus");

    terminal.reconnect().unwrap();
    assert_eq!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting {
            attempt: 1,
            attempts: 1
        }
    );
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
    events.shell_pid(&mut terminal).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_focus_or_wake_event_retries_an_eligible_terminal_once() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;
    let registry = TerminalRegistry::default();
    let id = registry.insert(Box::new(terminal));

    fx.down.store(true, Ordering::SeqCst);
    fx.sshd.drop_connections();
    // Focus during the automatic attempts does not interrupt their backoff
    // or queue a later attempt.
    for attempt in 1..=POLICY.attempts {
        assert_eq!(
            events.state(EVENT_WAIT).await,
            ConnectionState::Reconnecting {
                attempt,
                attempts: POLICY.attempts,
            }
        );
        registry.reconnect_disconnected();
    }
    assert!(matches!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Disconnected { .. }
    ));
    assert_eq!(fx.connects.load(Ordering::SeqCst), 4);

    registry.reconnect_disconnected();
    assert_eq!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting {
            attempt: 1,
            attempts: 1,
        }
    );
    assert!(matches!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Disconnected { .. }
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.rx.recv())
            .await
            .is_err()
    );
    assert_eq!(fx.connects.load(Ordering::SeqCst), 5);

    fx.down.store(false, Ordering::SeqCst);
    registry.reconnect_disconnected();
    assert_eq!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting {
            attempt: 1,
            attempts: 1,
        }
    );
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
    registry.close(id).unwrap();
    registry.reconnect_disconnected();
    assert_eq!(fx.connects.load(Ordering::SeqCst), 6);
}

#[tokio::test(flavor = "multi_thread")]
async fn focus_or_wake_leaves_an_authentication_rejection_disconnected() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;
    let registry = TerminalRegistry::default();
    let id = registry.insert(Box::new(terminal));

    fx.prompts.wrong_password.store(true, Ordering::SeqCst);
    fx.sshd.drop_connections();
    assert!(matches!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting { attempt: 1, .. }
    ));
    let ConnectionState::Disconnected { reason, .. } = events.state(EVENT_WAIT).await else {
        panic!("an authentication failure should stop reconnecting");
    };
    assert!(reason.contains("authentication failed"), "{reason}");
    fx.prompts.wrong_password.store(false, Ordering::SeqCst);

    registry.reconnect_disconnected();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), events.rx.recv())
            .await
            .is_err()
    );
    assert_eq!(fx.connects.load(Ordering::SeqCst), 2);

    // A manual retry remains available after the failure.
    registry.reconnect(id).unwrap();
    assert!(matches!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting { attempts: 1, .. }
    ));
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
}

#[tokio::test(flavor = "multi_thread")]
async fn two_terminals_report_one_failed_reconnection_for_their_shared_connection() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (mut first, mut first_events) = fx.open().await;
    let (mut second, mut second_events) = fx.open().await;
    first_events.shell_pid(&mut first).await;
    second_events.shell_pid(&mut second).await;

    fx.down.store(true, Ordering::SeqCst);
    fx.sshd.drop_connections();
    let mut failures = 0;
    for events in [&mut first_events, &mut second_events] {
        loop {
            if let ConnectionState::Disconnected {
                report_reconnect_failure,
                ..
            } = events.state(EVENT_WAIT).await
            {
                failures += usize::from(report_reconnect_failure);
                break;
            }
        }
    }
    assert_eq!(failures, 1);

    first.reconnect().unwrap();
    assert!(matches!(
        first_events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting { .. }
    ));
    assert!(matches!(
        first_events.state(EVENT_WAIT).await,
        ConnectionState::Disconnected {
            report_reconnect_failure: false,
            ..
        }
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_keepalive_override_notices_a_silent_server() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let mut fx = Fixture::new(sshd);
    fx.manager
        .set_keepalive_interval(Some(Duration::from_secs(30)));
    fx.host.keepalive_seconds = Some(1);

    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;
    fx.sshd.pause();
    let noticed = tokio::time::timeout(Duration::from_secs(20), events.state(EVENT_WAIT)).await;
    fx.sshd.unpause();

    assert!(
        matches!(
            noticed,
            Ok(ConnectionState::Reconnecting { attempt: 1, .. })
        ),
        "expected an idle Connection to drop within three 1 s intervals and the grace period: {noticed:?}"
    );
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
    events.shell_pid(&mut terminal).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_host_keepalive_uses_the_jump_hosts_override() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let mut fx = Fixture::new(sshd);
    // Both hops use the same test sshd, but each has its own Connection.
    let target = Host {
        id: HostId::from("behind-flaky".to_owned()),
        address: "127.0.0.1".into(),
        port: 22,
        keepalive_seconds: Some(0),
        ..fx.host.clone()
    };
    fx.host.keepalive_seconds = Some(1);
    let connection = fx
        .manager
        .connect_through(&[fx.host], &target, fx.prompts.clone())
        .await
        .unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let _shell = connection
        .open_shell(SIZE, move |event| {
            if matches!(event, TerminalEvent::Exit { .. }) {
                let _ = tx.send(event);
            }
        })
        .await
        .unwrap();

    fx.sshd.pause();
    // Three silent 1 s intervals, then the grace period.
    let noticed = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await;
    fx.sshd.unpause();

    assert!(
        matches!(noticed, Ok(Some(TerminalEvent::Exit { code: None }))),
        "{noticed:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_frozen_server_shows_as_unwell_and_normal_again_once_it_answers() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let mut fx = Fixture::new(sshd);
    // Three silent 2 s intervals and the grace period drop it: 16 s, well
    // after the first unanswered keepalive.
    fx.host.keepalive_seconds = Some(2);
    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;

    fx.sshd.pause();
    let unwell = tokio::time::timeout(
        Duration::from_secs(6),
        events.health(EVENT_WAIT, |health| health != ConnectionHealth::Normal),
    )
    .await;
    fx.sshd.unpause();

    assert!(
        matches!(
            unwell,
            Ok(ConnectionHealth::Slow | ConnectionHealth::Unresponsive)
        ),
        "a waiting keepalive makes it slow, then unresponsive: {unwell:?}"
    );
    events
        .health(Duration::from_secs(15), |health| {
            health == ConnectionHealth::Normal
        })
        .await;
    events.shell_pid(&mut terminal).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn typed_input_without_an_echo_notices_a_frozen_server_long_before_a_keepalive() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let mut fx = Fixture::new(sshd);
    fx.host.keepalive_seconds = Some(30);
    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;

    fx.sshd.pause();
    let typed = Instant::now();
    terminal.write(b"x").unwrap();
    let noticed = tokio::time::timeout(
        Duration::from_secs(10),
        events.health(EVENT_WAIT, |health| {
            health == ConnectionHealth::Unresponsive
        }),
    )
    .await;
    let waited = typed.elapsed();
    fx.sshd.unpause();

    assert!(noticed.is_ok(), "not reported unresponsive in time");
    // An echo wait (1 s) and an unanswered probe (3 s), not a 30 s keepalive.
    assert!(waited < Duration::from_secs(8), "noticed after {waited:?}");
    events
        .health(Duration::from_secs(15), |health| {
            health == ConnectionHealth::Normal
        })
        .await;
    // Rub out the typed character; the same shell is still there.
    terminal.write(b"\x7f").unwrap();
    events.shell_pid(&mut terminal).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn keepalives_at_the_configured_interval_notice_a_silent_server() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let mut disabled = Fixture::new(sshd.clone());
    disabled
        .manager
        .set_keepalive_interval(Some(Duration::from_secs(1)));
    disabled.host.keepalive_seconds = Some(0);
    let (mut idle_terminal, mut idle_events) = disabled.open().await;
    let idle_pid = idle_events.shell_pid(&mut idle_terminal).await;

    let fx = Fixture::new(sshd);
    fx.manager
        .set_keepalive_interval(Some(Duration::from_secs(1)));
    let (mut terminal, mut events) = fx.open().await;
    events.shell_pid(&mut terminal).await;

    // Nothing is closed; the server just stops answering.
    let frozen = Instant::now();
    fx.sshd.pause();
    let noticed = events.state(EVENT_WAIT).await;
    let waited = frozen.elapsed();
    fx.sshd.unpause();

    assert!(
        matches!(noticed, ConnectionState::Reconnecting { attempt: 1, .. }),
        "{noticed:?}"
    );
    // Three unanswered 1 s keepalives and the grace period; the 30 s
    // default would take minutes.
    assert!(waited < Duration::from_secs(25), "noticed after {waited:?}");
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
    events.shell_pid(&mut terminal).await;
    assert_eq!(idle_events.shell_pid(&mut idle_terminal).await, idle_pid);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_short_freeze_past_the_keepalive_limit_keeps_the_original_shell() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let mut fx = Fixture::new(sshd);
    // Suspected lost after three silent 1 s intervals (about 4 s), then
    // probed through the grace period before it is given up.
    fx.host.keepalive_seconds = Some(1);
    let (mut terminal, mut events) = fx.open().await;
    let before = events.shell_pid(&mut terminal).await;

    fx.sshd.pause();
    events
        .health(Duration::from_secs(10), |health| {
            health == ConnectionHealth::Unresponsive
        })
        .await;
    // Well past the keepalive limit, inside the grace period.
    tokio::time::sleep(Duration::from_secs(5)).await;
    fx.sshd.unpause();

    // Any Connection change here fails the wait.
    events
        .health(Duration::from_secs(15), |health| {
            health == ConnectionHealth::Normal
        })
        .await;
    let after = events.shell_pid(&mut terminal).await;
    assert_eq!(before, after, "the Terminal keeps its original shell");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_long_freeze_ends_the_grace_period_and_reconnects_to_a_new_shell() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let mut fx = Fixture::new(sshd);
    fx.host.keepalive_seconds = Some(1);
    let (mut terminal, mut events) = fx.open().await;
    let before = events.shell_pid(&mut terminal).await;

    let frozen = Instant::now();
    fx.sshd.pause();
    let noticed = events.state(Duration::from_secs(40)).await;
    let waited = frozen.elapsed();
    fx.sshd.unpause();

    assert!(
        matches!(noticed, ConnectionState::Reconnecting { attempt: 1, .. }),
        "{noticed:?}"
    );
    // The keepalive limit (about 4 s) and then the whole grace period.
    assert!(
        waited >= Duration::from_secs(12),
        "given up after {waited:?}, before the grace period ended"
    );
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);
    let after = events.shell_pid(&mut terminal).await;
    assert_ne!(before, after, "the Terminal runs a new shell");
}

#[tokio::test(flavor = "multi_thread")]
async fn shell_integration_goes_into_the_new_shell_after_a_reconnect() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (mut terminal, mut events) = fx.open_with(true).await;
    assert_eq!(events.cwd(EVENT_WAIT).await, "/home/tester");
    terminal.write(b"cd /srv/files\r").unwrap();
    assert_eq!(events.cwd(EVENT_WAIT).await, "/srv/files");
    let ShellIntegrationEvent::PromptStart {
        prompt_id: before_reconnect,
    } = events.marker().await
    else {
        panic!("expected a prompt before losing the Connection");
    };

    fx.sshd.drop_connections();
    assert!(matches!(
        events.state(EVENT_WAIT).await,
        ConnectionState::Reconnecting { .. }
    ));
    assert_eq!(events.state(EVENT_WAIT).await, ConnectionState::Connected);

    // The new shell reports its initial prompt, then restores the previous directory.
    assert_eq!(events.cwd(EVENT_WAIT).await, "/home/tester");
    assert_eq!(events.cwd(EVENT_WAIT).await, "/srv/files");
    let ShellIntegrationEvent::PromptStart {
        prompt_id: after_reconnect,
    } = events.marker().await
    else {
        panic!("expected a prompt from the replacement shell");
    };
    assert!(after_reconnect > before_reconnect);
    terminal
        .follow_file_directory(before_reconnect, "/tmp")
        .unwrap();
    let line = "cd /srv/files/docs";
    terminal.write(format!("{line}\r").as_bytes()).unwrap();
    assert_eq!(
        events.marker().await,
        ShellIntegrationEvent::CommandStart {
            command_line: Some(line.into()),
            trusted: true,
        }
    );
    assert_eq!(
        events.marker().await,
        ShellIntegrationEvent::CommandEnd { exit_code: 0 }
    );
    assert_eq!(events.cwd(EVENT_WAIT).await, "/srv/files/docs");
    let ShellIntegrationEvent::PromptStart { prompt_id } = events.marker().await else {
        panic!("expected a prompt after changing the directory");
    };
    terminal.follow_file_directory(prompt_id, "/tmp").unwrap();
    assert_eq!(events.cwd(EVENT_WAIT).await, "/tmp");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_on_a_frozen_server_fails_at_its_deadline() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let connection = fx
        .manager
        .connect(&fx.host, Arc::new(TrustingPrompter::default()))
        .await
        .unwrap();

    fx.sshd.pause();
    let started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        connection.exec("hostname", ExecLimits::within(Duration::from_secs(2))),
    )
    .await;
    let waited = started.elapsed();
    fx.sshd.unpause();

    let result = result.expect("the command must not hang past its deadline");
    assert!(matches!(result, Err(ExecError::TimedOut)), "{result:?}");
    assert!(waited < Duration::from_secs(4), "failed after {waited:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_held_connection_that_drops_is_reported_and_let_go() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let fx = Fixture::new(sshd);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let held = HeldConnections::with_listener(move |event| {
        let _ = tx.send(event);
    });
    let connection = fx
        .manager
        .connect(&fx.host, Arc::new(TrustingPrompter::default()))
        .await
        .unwrap();
    held.hold(&fx.host.id, connection);
    let first = tokio::time::timeout(EVENT_WAIT, rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(first.held);

    fx.sshd.drop_connections();

    let event = tokio::time::timeout(EVENT_WAIT, rx.recv())
        .await
        .expect("the drop is reported in time")
        .unwrap();
    assert_eq!(event.host_id, fx.host.id);
    assert!(!event.held);
    assert!(held.list().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn dropping_the_connection_during_upload_keeps_the_remote_original() {
    let Some(sshd) = support::sshd(Service::Flaky) else {
        return;
    };
    let _turn = SERVER.lock().await;
    let f = Fixture::new(sshd);
    let dir = f
        .sshd
        .run_as_tester("mktemp -d /home/tester/transfer.XXXXXXXX");
    let dir = dir.trim();
    let file = format!("{dir}/report.bin");
    f.sshd.run_as_tester(&format!(
        "printf 'original' > '{file}' && chmod 0750 '{file}'"
    ));
    let local = f._known_hosts.path().join("report.bin");
    let bytes = vec![17; 5 * 1024 * 1024];
    std::fs::write(&local, &bytes).unwrap();

    let (manager, host) = (f.manager.clone(), f.host.clone());
    let open: OpenRemote = Arc::new(move || {
        let (manager, host) = (manager.clone(), host.clone());
        Box::pin(async move {
            let connection = manager
                .connect(&host, Arc::new(TrustingPrompter::default()))
                .await
                .map_err(|e| FsError::Protocol(e.to_string()))?;
            let fs: Arc<dyn RemoteFs> = Arc::new(connection.open_sftp().await?);
            Ok(fs)
        })
    });

    let dropped = Arc::new(AtomicBool::new(false));
    let disconnected = dropped.clone();
    let sshd = f.sshd.clone();
    let (tx, mut events) = mpsc::unbounded_channel();
    let queue = TransferQueue::new(Arc::new(DiskFs), move |t| {
        if t.state == TransferState::Running
            && t.bytes_done > 0
            && t.bytes_done < t.bytes_total
            && !disconnected.swap(true, Ordering::SeqCst)
        {
            sshd.drop_connections();
        }
        let _ = tx.send(t.clone());
    });
    // The overwritten file keeps its own mode.
    queue.set_keep_metadata(false);

    async fn wait_for(
        events: &mut mpsc::UnboundedReceiver<Transfer>,
        predicate: impl Fn(&TransferState) -> bool,
    ) -> Transfer {
        tokio::time::timeout(EVENT_WAIT, async {
            loop {
                let transfer = events.recv().await.unwrap();
                if predicate(&transfer.state) {
                    return transfer;
                }
            }
        })
        .await
        .expect("expected transfer state")
    }

    let transfer = queue.upload(open.clone(), local, dir.to_owned());
    wait_for(&mut events, |state| {
        matches!(state, TransferState::Conflict { .. })
    })
    .await;
    queue.answer(transfer, ConflictAnswer::Overwrite);
    let failed = wait_for(&mut events, |state| {
        matches!(state, TransferState::Failed { .. } | TransferState::Done)
    })
    .await;
    assert!(
        matches!(failed.state, TransferState::Failed { .. }),
        "{failed:?}"
    );
    assert!(dropped.load(Ordering::SeqCst));
    // Check directly in the container, independently of reconnect and cleanup.
    assert_eq!(f.sshd.run_as_tester(&format!("cat '{file}'")), "original");

    queue.retry(transfer);
    wait_for(&mut events, |state| {
        matches!(state, TransferState::Conflict { .. })
    })
    .await;
    queue.answer(transfer, ConflictAnswer::Overwrite);
    let retried = wait_for(&mut events, |state| {
        matches!(state, TransferState::Failed { .. } | TransferState::Done)
    })
    .await;
    assert_eq!(retried.state, TransferState::Done);

    let fs = open().await.unwrap();
    assert_eq!(fs.read_file(&file).await.unwrap(), bytes);
    assert_eq!(fs.stat(&file).await.unwrap().permissions, Some(0o750));
    let entries = fs.list_dir(dir).await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "report.bin");
    remove_tree(&*fs, dir).await.unwrap();
}
