//! In-terminal transfer against Docker OpenSSH with the `trz` / `tsz`
//! server programs: `tsz` in a remote Terminal downloads files into the
//! folder the local end names, byte for byte; the screen, the Terminal log
//! and the Recording show progress text, never the protocol; Ctrl-C stops a
//! download and the Terminal goes on working.

mod support;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use sshastra_core::files::{DiskFs, LocalFs};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter,
    RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::{
    InTerminalTransfer, LocalEnd, TerminalEvent, TerminalId, TerminalOutput, TerminalRegistry,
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

/// The local end of the tests: downloads go to one folder, or are declined.
struct Downloads {
    folder: Option<PathBuf>,
    asked: AtomicUsize,
}

impl LocalEnd for Downloads {
    fn fs(&self) -> Arc<dyn LocalFs> {
        Arc::new(DiskFs)
    }

    fn download_directory(&self) -> BoxFuture<'static, Option<PathBuf>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let folder = self.folder.clone();
        Box::pin(async move { folder })
    }
}

fn host(sshd: &Sshd) -> Host {
    Host {
        id: HostId::from(format!("transfer-{}", sshd.port)),
        name: "transfer".into(),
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
    }
}

/// A remote Terminal in a registry with its log and Recording running, and
/// the screen its output draws.
struct Shell {
    registry: TerminalRegistry,
    id: TerminalId,
    rx: mpsc::UnboundedReceiver<TerminalEvent>,
    screen: vt100::Parser,
    output: Vec<u8>,
    log: PathBuf,
    recording: PathBuf,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
}

impl Shell {
    async fn open(sshd: &Sshd, end: Arc<Downloads>) -> Self {
        let known_hosts = tempfile::tempdir().unwrap();
        let logs = tempfile::tempdir().unwrap();
        let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
            known_hosts.path().join("known_hosts"),
        )));
        let host = host(sshd);
        let mut options = RemoteTerminalOptions::for_host(&host, true);
        options.in_terminal_transfer = InTerminalTransfer::new(end);
        let connect = move || {
            let (manager, host) = (manager.clone(), host.clone());
            async move { manager.connect(&host, Arc::new(TrustingPrompter)).await }
        };
        let output = Arc::new(TerminalOutput::new("transfer", SIZE, None, |_, _| {}));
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
        let recording = registry.start_recording(id, logs.path()).unwrap();
        let mut shell = Self {
            registry,
            id,
            rx,
            screen: vt100::Parser::new(SIZE.rows, SIZE.cols, 0),
            output: Vec::new(),
            log,
            recording,
            _dirs: (known_hosts, logs),
        };
        shell.wait_for(|text| text.contains('$')).await;
        shell
    }

    fn type_line(&self, line: &str) {
        self.press(format!("{line}\r").as_bytes());
    }

    fn press(&self, keys: &[u8]) {
        self.registry.write(self.id, keys).unwrap();
    }

    fn text(&self) -> String {
        self.screen.screen().contents()
    }

    /// Takes in output until `done` holds for the screen text.
    async fn wait_for(&mut self, mut done: impl FnMut(&str) -> bool) {
        let deadline = Instant::now() + WAIT;
        while !done(&self.text()) {
            let left = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Some(TerminalEvent::Output(bytes))) => {
                    self.screen.process(&bytes);
                    self.output.extend_from_slice(&bytes);
                }
                Ok(Some(TerminalEvent::Exit { .. }) | None) => {
                    panic!("the Terminal ended; screen:\n{}", self.text())
                }
                Ok(Some(_)) => {}
                Err(_) => panic!("timed out; screen:\n{}", self.text()),
            }
        }
    }

    /// Ends the log and Recording and returns their contents.
    fn finish(&self) -> (String, String) {
        self.registry.stop_log(self.id).unwrap();
        self.registry.stop_recording(self.id).unwrap();
        (
            std::fs::read_to_string(&self.log).unwrap(),
            std::fs::read_to_string(&self.recording).unwrap(),
        )
    }
}

/// What the protocol puts on the wire; none of it may reach the screen.
fn assert_no_protocol(what: &str, text: &str) {
    for marker in [
        "::TRZSZ:TRANSFER",
        "#ACT:",
        "#CFG:",
        "#NAME:",
        "#DATA:",
        "#MD5:",
    ] {
        assert!(!text.contains(marker), "{what} shows {marker:?}:\n{text}");
    }
}

/// A scratch folder on the server with a text file, a file holding every
/// byte value, and an empty file; returns its path.
fn remote_files(sshd: &Sshd) -> String {
    let dir = format!("/home/tester/itt-{}", uuid::Uuid::new_v4().simple());
    sshd.run_as_tester(&format!(
        "set -e; mkdir -p {dir}; cd {dir}; seq 1 300000 > numbers.txt; \
         for i in $(seq 0 255); do printf \"\\\\$(printf %03o $i)\"; done > b; \
         for i in $(seq 1 2000); do cat b; done > bytes.bin; rm b; : > empty"
    ));
    dir
}

fn numbers() -> Vec<u8> {
    (1..=300_000)
        .map(|n| format!("{n}\n"))
        .collect::<String>()
        .into_bytes()
}

fn bytes() -> Vec<u8> {
    (0..2000).flat_map(|_| 0..=255u8).collect()
}

fn names(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tsz_downloads_files_byte_for_byte_and_shows_only_progress() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    // A file already there is kept; the download gets a new name.
    std::fs::write(folder.path().join("empty"), b"keep me").unwrap();
    let end = Arc::new(Downloads {
        folder: Some(folder.path().to_owned()),
        asked: AtomicUsize::new(0),
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("cd {dir} && tsz numbers.txt bytes.bin empty"));
    shell.wait_for(|text| text.contains("Saved 3 files")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(end.asked.load(Ordering::SeqCst), 1);
    assert_eq!(
        names(folder.path()),
        ["bytes.bin", "empty", "empty (1)", "numbers.txt"]
    );
    assert_eq!(
        std::fs::read(folder.path().join("numbers.txt")).unwrap(),
        numbers()
    );
    assert_eq!(
        std::fs::read(folder.path().join("bytes.bin")).unwrap(),
        bytes()
    );
    assert_eq!(
        std::fs::read(folder.path().join("empty")).unwrap(),
        b"keep me"
    );
    assert_eq!(std::fs::read(folder.path().join("empty (1)")).unwrap(), b"");

    let screen = shell.text();
    assert_no_protocol("the screen", &screen);
    assert_no_protocol("the output", &String::from_utf8_lossy(&shell.output));
    let (log, recording) = shell.finish();
    assert_no_protocol("the log", &log);
    assert_no_protocol("the Recording", &recording);
    assert!(log.contains("numbers.txt"), "{log}");
    assert!(log.contains("after-42"), "{log}");
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ctrl_c_stops_a_download_and_the_terminal_goes_on() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = format!("/home/tester/itt-{}", uuid::Uuid::new_v4().simple());
    // Large enough to be under way when Ctrl-C arrives.
    sshd.run_as_tester(&format!(
        "set -e; mkdir -p {dir}; head -c 200000000 /dev/urandom > {dir}/big.bin"
    ));
    let folder = tempfile::tempdir().unwrap();
    let end = Arc::new(Downloads {
        folder: Some(folder.path().to_owned()),
        asked: AtomicUsize::new(0),
    });
    let mut shell = Shell::open(&sshd, end).await;

    shell.type_line(&format!("tsz {dir}/big.bin"));
    shell
        .wait_for(|text| text.contains("big.bin") && text.contains('%'))
        .await;
    shell.press(b"\x03");
    shell.wait_for(|text| text.contains("Stopped")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert!(
        names(folder.path()).is_empty(),
        "{:?}",
        names(folder.path())
    );
    assert_no_protocol("the screen", &shell.text());
    let (log, _) = shell.finish();
    assert_no_protocol("the log", &log);
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn declining_the_folder_cancels_without_writing() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_files(&sshd);
    let end = Arc::new(Downloads {
        folder: None,
        asked: AtomicUsize::new(0),
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("tsz {dir}/numbers.txt"));
    shell.wait_for(|text| text.contains("Cancelled")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(end.asked.load(Ordering::SeqCst), 1);
    assert_no_protocol("the screen", &shell.text());
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}
