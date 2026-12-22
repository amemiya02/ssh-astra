//! Port knocking: a Host's knock sequence is sent before this computer opens
//! the SSH connection, by connects, reconnects and the connection test alike.
//! Uses the Docker `knock` service, whose port 22 reaches sshd only right
//! after the right knocks.

mod support;

use std::sync::Arc;

use sshastra_core::hosts::{Host, HostAuth, HostId, KnockPort, KnockProtocol, PortKnock};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectError, ConnectProgress, ConnectStage, ConnectionManager, HostKeyDecision,
    HostKeyPrompt, PasswordPrompt, ProgressStatus, Prompter, Secret,
};
use support::{Service, Sshd};

/// The `knock` service keeps one knock state: one test at a time.
static KNOCK_SERVICE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Answers;

impl Prompter for Answers {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::TrustForRun })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(support::PASSWORD)) })
    }
}

/// [`Answers`], keeping the steps reported.
#[derive(Default)]
struct Recording(std::sync::Mutex<Vec<ConnectProgress>>);

impl Prompter for Recording {
    fn progress(&self, progress: ConnectProgress) {
        self.0.lock().unwrap().push(progress);
    }

    fn confirm_host_key(&self, prompt: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Answers.confirm_host_key(prompt)
    }

    fn password(&self, prompt: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Answers.password(prompt)
    }
}

fn host(address: &str, port: u16, knock: Option<PortKnock>) -> Host {
    Host {
        id: HostId::from("knock".to_owned()),
        name: "knock".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: address.into(),
        port,
        user: support::USER.into(),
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
        proxy: sshastra_core::proxy::HostProxy::Direct,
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
        port_knock: knock,
        terminal: Default::default(),
    }
}

fn sequence(ports: impl IntoIterator<Item = (u16, &'static str)>) -> PortKnock {
    PortKnock {
        ports: ports
            .into_iter()
            .map(|(port, protocol)| KnockPort {
                port,
                protocol: match protocol {
                    "udp" => KnockProtocol::Udp,
                    _ => KnockProtocol::Tcp,
                },
            })
            .collect(),
        delay_ms: 300,
    }
}

fn manager() -> (tempfile::TempDir, ConnectionManager) {
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")));
    (dir, manager)
}

async fn knock_service() -> Option<(Sshd, tokio::sync::MutexGuard<'static, ()>)> {
    let sshd = support::sshd(Service::Knock)?;
    let guard = KNOCK_SERVICE.lock().await;
    Some((sshd, guard))
}

#[tokio::test(flavor = "multi_thread")]
async fn without_knocking_the_host_cannot_be_reached() {
    let Some((sshd, _one_at_a_time)) = knock_service().await else {
        return;
    };
    let (_dir, manager) = manager();

    let err = manager
        .connect(&host(&sshd.host, sshd.port, None), Arc::new(Answers))
        .await
        .unwrap_err();

    assert!(
        !matches!(err, ConnectError::AuthenticationFailed),
        "{err:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn after_the_right_knocks_the_host_connects() {
    let Some((sshd, _one_at_a_time)) = knock_service().await else {
        return;
    };
    let (_dir, manager) = manager();
    let knock = sequence(sshd.knock_ports());

    let connection = manager
        .connect(&host(&sshd.host, sshd.port, Some(knock)), Arc::new(Answers))
        .await
        .unwrap();

    let output = connection
        .exec(
            "hostname",
            sshastra_core::ssh::ExecLimits::within(std::time::Duration::from_secs(10)),
        )
        .await
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "knock");
}

#[tokio::test(flavor = "multi_thread")]
async fn knocks_in_the_wrong_order_fail_as_port_knocking_not_authentication() {
    let Some((sshd, _one_at_a_time)) = knock_service().await else {
        return;
    };
    let (_dir, manager) = manager();
    let mut ports = sshd.knock_ports();
    ports.reverse();

    let err = manager
        .connect(
            &host(&sshd.host, sshd.port, Some(sequence(ports))),
            Arc::new(Answers),
        )
        .await
        .unwrap_err();

    assert!(
        matches!(err, ConnectError::PortKnockClosed { .. }),
        "{err:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_connection_test_knocks_too() {
    let Some((sshd, _one_at_a_time)) = knock_service().await else {
        return;
    };
    let (_dir, manager) = manager();

    let unknocked = manager
        .test_connection(&[], &host(&sshd.host, sshd.port, None), Arc::new(Answers))
        .await;
    assert!(unknocked.is_err());

    let knock = sequence(sshd.knock_ports());
    let recording = Arc::new(Recording::default());
    manager
        .test_connection(
            &[],
            &host(&sshd.host, sshd.port, Some(knock)),
            recording.clone(),
        )
        .await
        .unwrap();

    // Knocking is a step of its own, between resolving and the TCP connect.
    use ConnectStage::*;
    let steps: Vec<_> = recording
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|step| step.status == ProgressStatus::Succeeded)
        .map(|step| step.stage)
        .collect();
    assert_eq!(steps, [Resolve, Knock, Reach, HostKey, Authenticate]);
}

#[tokio::test]
async fn a_knock_that_cannot_be_sent_is_its_own_error() {
    let (_dir, manager) = manager();
    // `.invalid` never resolves (RFC 2606).
    let knock = sequence([(7001, "tcp")]);

    let err = manager
        .connect(
            &host("knock-target.invalid", 22, Some(knock)),
            Arc::new(Answers),
        )
        .await
        .unwrap_err();

    assert!(
        matches!(err, ConnectError::PortKnockFailed { .. }),
        "{err:?}"
    );
}
