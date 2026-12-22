//! Keyboard-interactive with a second factor, against the `kbdint` sshd in
//! Docker (`support::OTP_USER`: password, then "Verification code:"). The
//! saved password answers only the password question; a verification code
//! is always the user's, never saved and never sent again, and reconnecting
//! stops once the user declines to give one.

mod support;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use sshastra_core::credentials::{CredentialKind, CredentialVault, MemoryVault};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectError, ConnectionManager, HostKeyDecision, HostKeyPrompt,
    KeyboardInteractivePrompt, PasswordPrompt, PromptKind, Prompter, ReconnectPolicy,
    RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::{ConnectionState, TerminalEvent, TerminalRegistry, TerminalSize};
use support::{Service, Sshd, OTP_USER};
use tokio::sync::mpsc;

/// One test at a time rewrites the user's codes.
static CODES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const EVENT_WAIT: Duration = Duration::from_secs(60);

/// Answers keyboard-interactive rounds from a script (an exhausted script
/// cancels) and records every question as `(kind, text)`.
#[derive(Default)]
struct CodePrompter {
    answers: Mutex<VecDeque<Option<Vec<String>>>>,
    asked: Mutex<Vec<(PromptKind, String)>>,
    passwords: AtomicUsize,
}

impl CodePrompter {
    fn answering(answers: &[Option<&[&str]>]) -> Arc<Self> {
        Arc::new(Self {
            answers: Mutex::new(
                answers
                    .iter()
                    .map(|a| a.map(|a| a.iter().map(|s| (*s).to_owned()).collect()))
                    .collect(),
            ),
            ..Self::default()
        })
    }

    fn asked(&self) -> Vec<(PromptKind, String)> {
        self.asked.lock().unwrap().clone()
    }
}

impl Prompter for CodePrompter {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::TrustForRun })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        self.passwords.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { None })
    }

    fn keyboard_interactive(
        &self,
        prompt: KeyboardInteractivePrompt,
    ) -> BoxFuture<'_, Option<Vec<String>>> {
        self.asked.lock().unwrap().extend(
            prompt
                .prompts
                .iter()
                .map(|q| (q.kind, q.text.trim().to_owned())),
        );
        let answer = self.answers.lock().unwrap().pop_front().flatten();
        Box::pin(async move { answer })
    }
}

fn otp_host(sshd: &Sshd) -> Host {
    Host {
        id: HostId::from(format!("otp-{}", sshd.port)),
        name: "otp sshd".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: sshd.host.clone(),
        port: sshd.port,
        user: OTP_USER.into(),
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

struct Fixture {
    sshd: Sshd,
    host: Host,
    vault: Arc<dyn CredentialVault>,
    manager: Arc<ConnectionManager>,
    _dir: tempfile::TempDir,
}

impl Fixture {
    /// A Host whose vault holds `saved` as its password.
    fn new(sshd: Sshd, saved: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let host = otp_host(&sshd);
        let vault: Arc<dyn CredentialVault> = Arc::new(MemoryVault::default());
        vault
            .set(&host.id, CredentialKind::Password, saved)
            .unwrap();
        let manager = Arc::new(
            ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")))
                .with_home_dir(dir.path())
                .with_vault(vault.clone()),
        );
        Self {
            sshd,
            host,
            vault,
            manager,
            _dir: dir,
        }
    }

    fn saved_password(&self) -> Option<String> {
        self.vault
            .get(&self.host.id, CredentialKind::Password)
            .unwrap()
    }
}

fn code_question() -> (PromptKind, String) {
    (PromptKind::OneTimeCode, "Verification code:".to_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn the_saved_password_answers_the_password_question_and_the_user_the_code() {
    let Some(sshd) = support::sshd(Service::KbdInt) else {
        return;
    };
    let _codes = CODES.lock().await;
    sshd.write_one_time_codes(&["11111111"]);
    let fx = Fixture::new(sshd, support::PASSWORD);
    let prompter = CodePrompter::answering(&[Some(&["11111111"])]);

    fx.manager
        .connect(&fx.host, prompter.clone())
        .await
        .unwrap();

    assert_eq!(prompter.asked(), [code_question()]);
    assert_eq!(prompter.passwords.load(Ordering::SeqCst), 0);
    assert_eq!(fx.saved_password().as_deref(), Some(support::PASSWORD));
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_the_code_cancels_the_connect_and_keeps_the_saved_password() {
    let Some(sshd) = support::sshd(Service::KbdInt) else {
        return;
    };
    let _codes = CODES.lock().await;
    sshd.write_one_time_codes(&["22222222"]);
    let fx = Fixture::new(sshd, support::PASSWORD);
    let prompter = CodePrompter::answering(&[None]);

    let result = fx.manager.connect(&fx.host, prompter.clone()).await;

    assert!(matches!(result, Err(ConnectError::Cancelled)), "{result:?}");
    assert_eq!(prompter.asked(), [code_question()]);
    assert_eq!(fx.saved_password().as_deref(), Some(support::PASSWORD));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_code_is_asked_for_again_not_sent_again() {
    let Some(sshd) = support::sshd(Service::KbdInt) else {
        return;
    };
    let _codes = CODES.lock().await;
    sshd.write_one_time_codes(&["33333333"]);
    let fx = Fixture::new(sshd, support::PASSWORD);
    let prompter = CodePrompter::answering(&[Some(&["99999999"]), Some(&["33333333"])]);

    fx.manager
        .connect(&fx.host, prompter.clone())
        .await
        .unwrap();

    // The saved password answers both password questions; each code is the
    // user's own.
    assert_eq!(prompter.asked(), [code_question(), code_question()]);
    assert_eq!(fx.saved_password().as_deref(), Some(support::PASSWORD));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_saved_password_the_server_rejects_is_forgotten_and_asked_for() {
    let Some(sshd) = support::sshd(Service::KbdInt) else {
        return;
    };
    let _codes = CODES.lock().await;
    sshd.write_one_time_codes(&["44444444"]);
    let fx = Fixture::new(sshd, "not the password any more");
    let prompter = CodePrompter::answering(&[Some(&[support::PASSWORD]), Some(&["44444444"])]);

    fx.manager
        .connect(&fx.host, prompter.clone())
        .await
        .unwrap();

    assert_eq!(
        prompter.asked(),
        [
            (PromptKind::Password, "Password:".to_owned()),
            code_question()
        ]
    );
    assert_eq!(fx.saved_password(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn reconnecting_stops_once_the_code_question_is_cancelled() {
    let Some(sshd) = support::sshd(Service::KbdInt) else {
        return;
    };
    let _codes = CODES.lock().await;
    sshd.write_one_time_codes(&["55555555"]);
    let fx = Fixture::new(sshd, support::PASSWORD);
    // A code for the first connect; the reconnect's question is cancelled.
    let prompter = CodePrompter::answering(&[Some(&["55555555"])]);
    let connects = Arc::new(AtomicUsize::new(0));
    let connect = {
        let (manager, host, prompter, connects) = (
            fx.manager.clone(),
            fx.host.clone(),
            prompter.clone(),
            connects.clone(),
        );
        move || {
            let (manager, host, prompter) = (manager.clone(), host.clone(), prompter.clone());
            connects.fetch_add(1, Ordering::SeqCst);
            async move { manager.connect(&host, prompter).await }
        }
    };
    let (tx, mut rx) = mpsc::unbounded_channel();
    let options = RemoteTerminalOptions {
        reconnect: ReconnectPolicy {
            attempts: 3,
            first_delay: Duration::from_millis(100),
        },
        ..RemoteTerminalOptions::default()
    };
    let terminal = RemoteTerminal::open_with_progress(
        connect,
        options,
        TerminalSize { cols: 80, rows: 24 },
        move |e| {
            let _ = tx.send(e);
        },
        fx.host.clone(),
        prompter.clone(),
    )
    .await
    .unwrap();
    let registry = TerminalRegistry::default();
    registry.insert(Box::new(terminal));

    fx.sshd.drop_connections_for(OTP_USER);

    let mut states = Vec::new();
    while !matches!(states.last(), Some(ConnectionState::Disconnected { .. })) {
        let event = tokio::time::timeout(EVENT_WAIT, rx.recv())
            .await
            .expect("no Terminal event in time")
            .expect("the Terminal's events ended");
        match event {
            // The first connect's own report, if any, comes before the drop.
            TerminalEvent::Connection(ConnectionState::Connected) if states.is_empty() => {}
            TerminalEvent::Connection(state) => states.push(state),
            exit @ TerminalEvent::Exit { .. } => panic!("the Terminal ended: {exit:?}"),
            _ => {}
        }
    }
    assert_eq!(
        states[0],
        ConnectionState::Reconnecting {
            attempt: 1,
            attempts: 3
        }
    );
    assert_eq!(states.len(), 2, "one try, then stopped: {states:?}");
    assert_eq!(connects.load(Ordering::SeqCst), 2);
    assert_eq!(prompter.asked(), [code_question(), code_question()]);

    // Nor does coming back to the app try again.
    registry.reconnect_disconnected();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(connects.load(Ordering::SeqCst), 2);
    assert_eq!(prompter.asked().len(), 2);
}
