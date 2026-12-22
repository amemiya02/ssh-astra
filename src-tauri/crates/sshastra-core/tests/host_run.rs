//! A Snippet run on several Hosts: one command over each Host's
//! Connection, a few Hosts at a time, each within its own deadline. The
//! scheduling tests use fake connects; the others run against the Docker
//! OpenSSH servers (skipped when Docker is unavailable, see `support`).

mod support;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::host_run::{
    run_on_hosts, HostRunError, HostRunEvent, HostRunLimits, HostRunOutcome, HostRunStop,
    HostRunTarget, MAX_CONCURRENT_HOSTS, MAX_HOST_RUN_TIMEOUT,
};
use sshastra_core::ssh::{
    BoxFuture, ConnectError, ConnectionManager, ExecError, HostKeyDecision, HostKeyPrompt,
    PasswordPrompt, Prompter, Secret,
};
use support::{Service, Sshd};

type Events<E> = Mutex<Vec<(usize, HostRunEvent<E>)>>;

fn finished<E>(events: &Events<E>, index: usize) -> Vec<String>
where
    E: std::fmt::Debug,
{
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|(at, event)| *at == index && matches!(event, HostRunEvent::Finished(_)))
        .map(|(_, event)| format!("{event:?}"))
        .collect()
}

fn every<T>(hosts: Vec<T>, command: &str) -> Vec<HostRunTarget<T>> {
    hosts
        .into_iter()
        .map(|host| HostRunTarget {
            host,
            command: command.to_owned(),
        })
        .collect()
}

#[test]
fn limits_are_kept_within_their_bounds() {
    let limits = HostRunLimits::new(Duration::from_secs(30)).with_concurrency(1000);
    assert_eq!(limits.concurrency(), MAX_CONCURRENT_HOSTS);
    assert_eq!(limits.timeout(), Duration::from_secs(30));

    let none = HostRunLimits::new(Duration::ZERO).with_concurrency(0);
    assert_eq!(none.concurrency(), 1);
    assert_eq!(none.timeout(), Duration::from_secs(1));

    let long = HostRunLimits::new(Duration::from_secs(1_000_000));
    assert_eq!(long.timeout(), MAX_HOST_RUN_TIMEOUT);
}

#[tokio::test]
async fn runs_at_most_the_concurrency_limit_of_hosts_at_once() {
    let in_flight = AtomicUsize::new(0);
    let peak = AtomicUsize::new(0);
    let targets = every((0..10).collect(), "true");
    let events: Events<String> = Mutex::default();

    run_on_hosts(
        &targets,
        HostRunLimits::new(Duration::from_secs(5)).with_concurrency(3),
        |_| async {
            let now = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(30)).await;
            in_flight.fetch_sub(1, Ordering::SeqCst);
            Err("unreachable".to_owned())
        },
        &HostRunStop::new(),
        |index, event| events.lock().unwrap().push((index, event)),
    )
    .await;

    assert_eq!(peak.load(Ordering::SeqCst), 3);
    let events = events.into_inner().unwrap();
    for index in 0..10 {
        let mine: Vec<_> = events.iter().filter(|(at, _)| *at == index).collect();
        assert!(matches!(mine[0].1, HostRunEvent::Connecting), "{mine:?}");
        assert!(
            matches!(
                &mine[1].1,
                HostRunEvent::Finished(HostRunOutcome::Failed(HostRunError::Connect(reason)))
                    if reason == "unreachable"
            ),
            "{mine:?}"
        );
        assert_eq!(mine.len(), 2);
    }
}

#[tokio::test]
async fn stopping_ends_the_hosts_connecting_and_skips_the_ones_waiting() {
    let stop = HostRunStop::new();
    let targets = every(vec![0, 1, 2], "true");
    let events: Events<String> = Mutex::default();
    let started = Instant::now();

    let run = run_on_hosts(
        &targets,
        HostRunLimits::new(Duration::from_secs(60)).with_concurrency(1),
        |_| std::future::pending(),
        &stop,
        |index, event| events.lock().unwrap().push((index, event)),
    );
    let stopper = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        stop.stop();
    };
    tokio::join!(run, stopper);

    assert!(started.elapsed() < Duration::from_secs(5));
    for index in 0..3 {
        assert_eq!(finished(&events, index), ["Finished(Failed(Stopped))"]);
    }
    let connecting = events
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, event)| matches!(event, HostRunEvent::Connecting))
        .count();
    assert_eq!(connecting, 1, "the waiting Hosts never start");
}

/// Trusts every host key and answers the Docker servers' password.
struct Trusting;

impl Prompter for Trusting {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::TrustForRun })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(support::PASSWORD.to_owned())) })
    }
}

fn host(name: &str, address: &str, port: u16) -> Host {
    Host {
        id: HostId::from(format!("run-{name}")),
        name: name.into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: address.into(),
        port,
        user: support::USER.into(),
        auth: HostAuth::Password,
        jump_host: None,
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
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        group_id: None,
    }
}

fn served(sshd: &Sshd, name: &str) -> Host {
    host(name, &sshd.host, sshd.port)
}

/// A loopback port nothing listens on: the connect is refused at once.
fn unreachable() -> Host {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    host("gone", "127.0.0.1", port)
}

async fn run(
    hosts: &[Host],
    command: &str,
    limits: HostRunLimits,
    stop: &HostRunStop,
) -> Events<ConnectError> {
    run_each(&every(hosts.to_vec(), command), limits, stop).await
}

async fn run_each(
    targets: &[HostRunTarget<Host>],
    limits: HostRunLimits,
    stop: &HostRunStop,
) -> Events<ConnectError> {
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")));
    let events: Events<ConnectError> = Mutex::default();
    run_on_hosts(
        targets,
        limits,
        |host| {
            let (host, manager) = (host.clone(), &manager);
            async move { manager.connect(&host, Arc::new(Trusting)).await }
        },
        stop,
        |index, event| events.lock().unwrap().push((index, event)),
    )
    .await;
    events
}

fn outcome(events: &Events<ConnectError>, index: usize) -> HostRunOutcome<ConnectError> {
    let mut events = events.lock().unwrap();
    let at = events
        .iter()
        .position(|(at, event)| *at == index && matches!(event, HostRunEvent::Finished(_)))
        .unwrap_or_else(|| panic!("Host {index} never finished"));
    match events.remove(at).1 {
        HostRunEvent::Finished(outcome) => outcome,
        _ => unreachable!(),
    }
}

#[tokio::test]
async fn each_host_reports_its_own_output_and_exit_code_and_an_unreachable_one_fails_alone() {
    let Some(ssh) = support::sshd(Service::Ssh) else {
        return;
    };
    let Some(jump) = support::sshd(Service::Jump) else {
        return;
    };
    let hosts = [served(&ssh, "ssh"), unreachable(), served(&jump, "jump")];

    let events = run(
        &hosts,
        r#"hostname; echo "to $(whoami)" >&2; [ "$(hostname)" = jump ] && exit 3; exit 0"#,
        HostRunLimits::new(Duration::from_secs(20)),
        &HostRunStop::new(),
    )
    .await;

    match outcome(&events, 0) {
        HostRunOutcome::Exited(output) => {
            assert_eq!(String::from_utf8_lossy(&output.stdout), "ssh\n");
            assert_eq!(String::from_utf8_lossy(&output.stderr), "to tester\n");
            assert_eq!(output.status, 0);
        }
        other => panic!("ssh: {other:?}"),
    }
    match outcome(&events, 2) {
        HostRunOutcome::Exited(output) => {
            assert_eq!(String::from_utf8_lossy(&output.stdout), "jump\n");
            assert_eq!(output.status, 3);
        }
        other => panic!("jump: {other:?}"),
    }
    assert!(
        matches!(
            outcome(&events, 1),
            HostRunOutcome::Failed(HostRunError::Connect(ConnectError::Unreachable(_)))
        ),
        "the unreachable Host fails with its connect error"
    );
}

#[tokio::test]
async fn a_command_past_its_deadline_fails_as_timed_out_while_the_others_finish() {
    let Some(ssh) = support::sshd(Service::Ssh) else {
        return;
    };
    let Some(jump) = support::sshd(Service::Jump) else {
        return;
    };
    let hosts = [served(&ssh, "ssh"), served(&jump, "jump")];
    let started = Instant::now();

    let events = run(
        &hosts,
        r#"[ "$(hostname)" = ssh ] && sleep 30; echo done"#,
        HostRunLimits::new(Duration::from_secs(2)),
        &HostRunStop::new(),
    )
    .await;

    assert!(started.elapsed() < Duration::from_secs(20));
    assert!(
        matches!(
            outcome(&events, 0),
            HostRunOutcome::Failed(HostRunError::Exec(ExecError::TimedOut))
        ),
        "the slow Host runs out of time"
    );
    match outcome(&events, 1) {
        HostRunOutcome::Exited(output) => assert_eq!(output.stdout, b"done\n"),
        other => panic!("jump: {other:?}"),
    }
}

#[tokio::test]
async fn stopping_ends_a_running_command() {
    let Some(ssh) = support::sshd(Service::Ssh) else {
        return;
    };
    let hosts = [served(&ssh, "ssh")];
    let stop = HostRunStop::new();
    let started = Instant::now();

    let (events, ()) = tokio::join!(
        run(
            &hosts,
            "echo started; sleep 30",
            HostRunLimits::new(Duration::from_secs(60)),
            &stop
        ),
        async {
            tokio::time::sleep(Duration::from_secs(2)).await;
            stop.stop();
        }
    );

    assert!(started.elapsed() < Duration::from_secs(10));
    let running = events
        .lock()
        .unwrap()
        .iter()
        .any(|(_, event)| matches!(event, HostRunEvent::Running));
    assert!(running, "the command had started");
    assert!(matches!(
        outcome(&events, 0),
        HostRunOutcome::Failed(HostRunError::Stopped)
    ));
}

#[tokio::test]
async fn each_host_runs_its_own_command() {
    let Some(ssh) = support::sshd(Service::Ssh) else {
        return;
    };
    let Some(jump) = support::sshd(Service::Jump) else {
        return;
    };
    let targets = [
        HostRunTarget {
            host: served(&ssh, "ssh"),
            command: "echo first".into(),
        },
        HostRunTarget {
            host: served(&jump, "jump"),
            command: "echo second".into(),
        },
    ];

    let events = run_each(
        &targets,
        HostRunLimits::new(Duration::from_secs(20)),
        &HostRunStop::new(),
    )
    .await;

    for (index, expected) in [(0, "first\n"), (1, "second\n")] {
        match outcome(&events, index) {
            HostRunOutcome::Exited(output) => {
                assert_eq!(String::from_utf8_lossy(&output.stdout), expected)
            }
            other => panic!("Host {index}: {other:?}"),
        }
    }
}
