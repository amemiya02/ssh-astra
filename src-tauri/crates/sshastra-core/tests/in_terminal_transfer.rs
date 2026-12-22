//! In-terminal transfer against Docker OpenSSH with the `trz` / `tsz`
//! server programs: `tsz` in a remote Terminal downloads files into the
//! folder the local end names once it accepts them (nothing is written
//! otherwise), and `trz` / `trz -d` upload the files and
//! folders it picks (or that were dropped), byte for byte; the screen, the
//! Terminal log and the Recording show progress text, never the protocol;
//! Ctrl-C stops a transfer and the Terminal goes on working; no transfer
//! starts while Broadcast types into the Terminal. Transfers also work inside
//! tmux and through `ssh` typed on a Jump host. `rz` / `sz` (ZMODEM) move
//! files byte for byte the same way, also through `ssh` on a Jump host and
//! on a Host with another charset; Ctrl-C leaves a clean prompt.

mod support;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use sshastra_core::files::{DiskFs, LocalFs};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt, Prompter,
    RemoteTerminal, RemoteTerminalOptions, Secret,
};
use sshastra_core::terminal::{
    DownloadAnswer, InTerminalTransfer, LocalEnd, ShellIntegrationEvent, ShellIntegrationStatus,
    TerminalCharset, TerminalEvent, TerminalId, TerminalOutput, TerminalRegistry, TerminalSize,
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

/// The local end of the tests: downloads are accepted or declined and go
/// to one folder, or are declined there; uploads send the paths given, or
/// are declined.
#[derive(Default)]
struct Downloads {
    /// The answer to whether to take a download; `None` declines.
    answer: Option<DownloadAnswer>,
    /// How often a download was offered.
    offered: AtomicUsize,
    folder: Option<PathBuf>,
    asked: AtomicUsize,
    uploads: Option<Vec<PathBuf>>,
    /// Each upload question, `true` for folders.
    upload_questions: Mutex<Vec<bool>>,
    /// Whether a transfer runs, as each change was reported.
    running: Mutex<Vec<bool>>,
}

impl Downloads {
    fn accepting(folder: &Path) -> Self {
        Self {
            answer: Some(DownloadAnswer::Accept),
            folder: Some(folder.to_owned()),
            ..Self::default()
        }
    }

    fn saving_to(folder: &Path) -> Arc<Self> {
        Arc::new(Self::accepting(folder))
    }

    fn uploading(paths: Vec<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            uploads: Some(paths),
            ..Self::default()
        })
    }
}

impl LocalEnd for Downloads {
    fn fs(&self) -> Arc<dyn LocalFs> {
        Arc::new(DiskFs)
    }

    fn accept_download(&self) -> BoxFuture<'static, DownloadAnswer> {
        self.offered.fetch_add(1, Ordering::SeqCst);
        let answer = self.answer.unwrap_or(DownloadAnswer::Decline);
        Box::pin(async move { answer })
    }

    fn download_directory(&self) -> BoxFuture<'static, Option<PathBuf>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let folder = self.folder.clone();
        Box::pin(async move { folder })
    }

    fn upload_paths(&self, folders: bool) -> BoxFuture<'static, Option<Vec<PathBuf>>> {
        self.upload_questions.lock().unwrap().push(folders);
        let paths = self.uploads.clone();
        Box::pin(async move { paths })
    }

    fn running(&self, running: bool) {
        self.running.lock().unwrap().push(running);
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

/// A remote Terminal in a registry with its log and Recording running, and
/// the screen its output draws.
struct Shell {
    registry: TerminalRegistry,
    id: TerminalId,
    rx: mpsc::UnboundedReceiver<TerminalEvent>,
    screen: vt100::Parser,
    output: Vec<u8>,
    /// The latest prompt Shell integration reported.
    prompt: Option<u64>,
    /// Shell integration reported it is available.
    available: bool,
    log: PathBuf,
    recording: PathBuf,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
}

impl Shell {
    async fn open(sshd: &Sshd, end: Arc<Downloads>) -> Self {
        Self::open_with(sshd, end, |_| {}).await
    }

    async fn open_with(sshd: &Sshd, end: Arc<Downloads>, change: impl FnOnce(&mut Host)) -> Self {
        let known_hosts = tempfile::tempdir().unwrap();
        let logs = tempfile::tempdir().unwrap();
        let manager = Arc::new(ConnectionManager::new(KnownHosts::new(
            known_hosts.path().join("known_hosts"),
        )));
        let mut host = host(sshd);
        change(&mut host);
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
            prompt: None,
            available: false,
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
    async fn wait_for(&mut self, done: impl FnMut(&str) -> bool) {
        if !self.wait_within(WAIT, done).await {
            panic!("timed out; screen:\n{}", self.text());
        }
    }

    /// Like [`wait_for`](Self::wait_for), but gives up after `within` and
    /// says whether `done` came to hold.
    async fn wait_within(&mut self, within: Duration, mut done: impl FnMut(&str) -> bool) -> bool {
        let deadline = Instant::now() + within;
        while !done(&self.text()) {
            let left = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Some(TerminalEvent::Output(bytes))) => {
                    self.screen.process(&bytes);
                    self.output.extend_from_slice(&bytes);
                }
                Ok(Some(TerminalEvent::ShellIntegration(ShellIntegrationEvent::PromptStart {
                    prompt_id,
                }))) => self.prompt = Some(prompt_id),
                Ok(Some(TerminalEvent::ShellIntegration(
                    ShellIntegrationEvent::Availability { status },
                ))) => self.available = status == ShellIntegrationStatus::Available,
                Ok(Some(TerminalEvent::Exit { .. }) | None) => {
                    panic!("the Terminal ended; screen:\n{}", self.text())
                }
                Ok(Some(_)) => {}
                Err(_) => return false,
            }
        }
        true
    }

    /// Takes in the events already sent; the prompt Shell integration
    /// reported last.
    fn latest_prompt(&mut self) -> u64 {
        self.take_events();
        self.prompt.expect("a prompt")
    }

    fn take_events(&mut self) {
        while let Ok(event) = self.rx.try_recv() {
            match event {
                TerminalEvent::Output(bytes) => {
                    self.screen.process(&bytes);
                    self.output.extend_from_slice(&bytes);
                }
                TerminalEvent::ShellIntegration(ShellIntegrationEvent::PromptStart {
                    prompt_id,
                }) => self.prompt = Some(prompt_id),
                TerminalEvent::ShellIntegration(ShellIntegrationEvent::Availability { status }) => {
                    self.available = status == ShellIntegrationStatus::Available
                }
                _ => {}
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
        assert!(
            !text.contains(marker),
            "{what} shows {marker:?}:\n{text}\n{text:?}"
        );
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
    let end = Downloads::saving_to(folder.path());
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("cd {dir} && tsz numbers.txt bytes.bin empty"));
    shell
        .wait_for(|text| prompt_after(text, "Saved 3 files"))
        .await;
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
    let end = Downloads::saving_to(folder.path());
    let mut shell = Shell::open(&sshd, end).await;

    shell.type_line(&format!("tsz {dir}/big.bin"));
    shell
        .wait_for(|text| text.contains("big.bin") && text.contains('%'))
        .await;
    shell.press(b"\x03");
    shell.wait_for(|text| prompt_after(text, "Stopped")).await;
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
        answer: Some(DownloadAnswer::Accept),
        ..Downloads::default()
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("tsz {dir}/numbers.txt"));
    shell.wait_for(|text| prompt_after(text, "Cancelled")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(end.asked.load(Ordering::SeqCst), 1);
    assert_no_protocol("the screen", &shell.text());
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_download_not_accepted_writes_nothing_and_asks_for_no_folder() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    let end = Arc::new(Downloads {
        answer: Some(DownloadAnswer::Decline),
        ..Downloads::accepting(folder.path())
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;
    // A trigger line in a file shown with `cat` is no different to the
    // Terminal from one the program prints.
    sshd.run_as_tester(&format!(
        "printf '\\033[s::TRZSZ:TRANSFER:S:1.2.0:1764380000000:0\\r\\n' > {dir}/trigger.txt"
    ));

    shell.type_line(&format!("tsz {dir}/numbers.txt"));
    shell.wait_for(|text| prompt_after(text, "Cancelled")).await;
    assert_no_protocol("the screen", &shell.text());
    // Nothing reads the answer to a shown file's trigger: the shell takes
    // it as a comment line.
    shell.type_line(&format!("cat {dir}/trigger.txt; echo shown-$((40+2))"));
    shell.wait_for(|text| text.contains("shown-42")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(end.offered.load(Ordering::SeqCst), 2);
    assert_eq!(end.asked.load(Ordering::SeqCst), 0);
    assert!(
        names(folder.path()).is_empty(),
        "{:?}",
        names(folder.path())
    );
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_host_whose_downloads_are_declined_says_so() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    let end = Arc::new(Downloads {
        answer: Some(DownloadAnswer::Refuse),
        ..Downloads::accepting(folder.path())
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("tsz {dir}/numbers.txt"));
    shell
        .wait_for(|text| prompt_after(text, "Not saved: downloads from this Host are declined"))
        .await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(end.asked.load(Ordering::SeqCst), 0);
    assert!(names(folder.path()).is_empty());
    assert_no_protocol("the screen", &shell.text());
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

/// The test files of `remote_files`, written to the local folder `dir`.
fn local_files(dir: &Path) {
    std::fs::write(dir.join("numbers.txt"), numbers()).unwrap();
    std::fs::write(dir.join("bytes.bin"), bytes()).unwrap();
    std::fs::write(dir.join("empty"), b"").unwrap();
}

fn md5_hex(data: &[u8]) -> String {
    format!("{:x}", md5::compute(data))
}

/// `md5sum` of each file under the server folder `dir`, and every path
/// there, both sorted.
fn remote_tree(sshd: &Sshd, dir: &str) -> (String, String) {
    let sums = sshd.run_as_tester(&format!(
        "cd {dir} && find . -type f -print0 | sort -z | xargs -0 -r md5sum"
    ));
    let paths = sshd.run_as_tester(&format!("cd {dir} && find . -mindepth 1 | sort"));
    (sums, paths)
}

fn scratch(sshd: &Sshd) -> String {
    let dir = format!("/home/tester/itt-{}", uuid::Uuid::new_v4().simple());
    sshd.run_as_tester(&format!("mkdir -p {dir}"));
    dir
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trz_uploads_the_picked_files_byte_for_byte() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let local = tempfile::tempdir().unwrap();
    local_files(local.path());
    let dir = scratch(&sshd);
    // A file already there is kept; the program gives the upload a new name.
    sshd.run_as_tester(&format!("echo keep > {dir}/empty"));
    let end = Downloads::uploading(
        ["numbers.txt", "bytes.bin", "empty"]
            .iter()
            .map(|name| local.path().join(name))
            .collect(),
    );
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("cd {dir} && trz"));
    shell
        .wait_for(|text| prompt_after(text, "Saved 3 files"))
        .await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(*end.upload_questions.lock().unwrap(), [false]);
    assert_eq!(*end.running.lock().unwrap(), [true, false]);
    let (sums, _) = remote_tree(&sshd, &dir);
    let expected = format!(
        "{}  ./bytes.bin\n{}  ./empty\n{}  ./empty.0\n{}  ./numbers.txt\n",
        md5_hex(&bytes()),
        md5_hex(b"keep\n"),
        md5_hex(b""),
        md5_hex(&numbers()),
    );
    assert_eq!(sums, expected);
    assert_no_protocol("the screen", &shell.text());
    assert_no_protocol("the output", &String::from_utf8_lossy(&shell.output));
    let (log, recording) = shell.finish();
    assert_no_protocol("the log", &log);
    assert_no_protocol("the Recording", &recording);
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trz_d_uploads_folders_and_files_byte_for_byte() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let local = tempfile::tempdir().unwrap();
    let tree = local.path().join("tree");
    std::fs::create_dir_all(tree.join("sub/deeper")).unwrap();
    std::fs::create_dir_all(tree.join("hollow")).unwrap();
    std::fs::write(tree.join("a.txt"), numbers()).unwrap();
    std::fs::write(tree.join("sub/bytes.bin"), bytes()).unwrap();
    std::fs::write(tree.join("sub/deeper/empty"), b"").unwrap();
    std::fs::write(local.path().join("top.txt"), b"top\n").unwrap();
    // A link to a file is sent as that file; a link to a folder is not followed.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(tree.join("a.txt"), tree.join("link")).unwrap();
        std::os::unix::fs::symlink(tree.join("sub"), tree.join("folder-link")).unwrap();
    }
    let dir = scratch(&sshd);
    let end = Downloads::uploading(vec![tree.clone(), local.path().join("top.txt")]);
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("cd {dir} && trz -d"));
    shell
        .wait_for(|text| prompt_after(text, "Saved 2 files"))
        .await;

    assert_eq!(*end.upload_questions.lock().unwrap(), [true]);
    let (sums, paths) = remote_tree(&sshd, &dir);
    let link = if cfg!(unix) {
        format!("{}  ./tree/link\n", md5_hex(&numbers()))
    } else {
        String::new()
    };
    let expected = format!(
        "{}  ./top.txt\n{}  ./tree/a.txt\n{link}{}  ./tree/sub/bytes.bin\n{}  ./tree/sub/deeper/empty\n",
        md5_hex(b"top\n"),
        md5_hex(&numbers()),
        md5_hex(&bytes()),
        md5_hex(b""),
    );
    assert_eq!(sums, expected);
    let link = if cfg!(unix) { "./tree/link\n" } else { "" };
    assert_eq!(
        paths,
        format!(
            "./top.txt\n./tree\n./tree/a.txt\n./tree/hollow\n{link}./tree/sub\n./tree/sub/bytes.bin\n./tree/sub/deeper\n./tree/sub/deeper/empty\n"
        )
    );
    assert_no_protocol("the screen", &shell.text());
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropped_paths_upload_into_the_shells_folder_without_asking() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let local = tempfile::tempdir().unwrap();
    std::fs::create_dir(local.path().join("folder")).unwrap();
    std::fs::write(local.path().join("folder/inside.txt"), b"inside\n").unwrap();
    std::fs::write(local.path().join("numbers.txt"), numbers()).unwrap();
    let dir = scratch(&sshd);
    // Any question would be declined: the dropped paths need none.
    let end = Arc::new(Downloads::default());
    let mut shell = Shell::open(&sshd, end.clone()).await;
    // Typed once Shell integration is ready, so the prompt after it is idle.
    let deadline = Instant::now() + WAIT;
    while !shell.available {
        assert!(Instant::now() < deadline, "Shell integration never started");
        tokio::time::sleep(Duration::from_millis(100)).await;
        shell.take_events();
    }
    shell.type_line(&format!("cd {dir}"));
    let name = dir.rsplit('/').next().unwrap().to_owned();
    shell
        .wait_for(|text| text.contains(&format!("{name}$")))
        .await;
    // Everything for that prompt has arrived.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let prompt = shell.latest_prompt();

    shell
        .registry
        .upload_at_prompt(
            shell.id,
            prompt,
            vec![
                local.path().join("numbers.txt"),
                local.path().join("folder"),
            ],
        )
        .unwrap();
    shell
        .wait_for(|text| prompt_after(text, "Saved 2 files"))
        .await;

    assert!(end.upload_questions.lock().unwrap().is_empty());
    let (sums, _) = remote_tree(&sshd, &dir);
    assert_eq!(
        sums,
        format!(
            "{}  ./folder/inside.txt\n{}  ./numbers.txt\n",
            md5_hex(b"inside\n"),
            md5_hex(&numbers())
        )
    );
    // A prompt that is no longer idle types nothing.
    shell.type_line("echo busy-$((40+2))");
    shell.wait_for(|text| text.contains("busy-42")).await;
    shell
        .registry
        .upload_at_prompt(shell.id, prompt, vec![local.path().join("numbers.txt")])
        .unwrap();
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;
    assert_eq!(*end.running.lock().unwrap(), [true, false]);
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_transfer_starts_while_broadcast_types_into_the_terminal() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    let end = Downloads::saving_to(folder.path());
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.registry.set_broadcasting(shell.id, true).unwrap();
    shell.type_line(&format!("tsz {dir}/numbers.txt"));
    shell.wait_for(|text| prompt_after(text, "Broadcast")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;
    assert_eq!(end.asked.load(Ordering::SeqCst), 0);
    assert!(names(folder.path()).is_empty());

    shell.registry.set_broadcasting(shell.id, false).unwrap();
    shell.type_line(&format!("tsz {dir}/numbers.txt"));
    shell
        .wait_for(|text| prompt_after(text, "Saved 1 file"))
        .await;
    assert_eq!(names(folder.path()), ["numbers.txt"]);
    assert_no_protocol("the screen", &shell.text());
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ctrl_c_stops_an_upload_and_the_terminal_goes_on() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let local = tempfile::tempdir().unwrap();
    // Large enough to be under way when Ctrl-C arrives; random, so it
    // does not compress away.
    let mut state = 0x2545_f491_4f6c_dd1du64;
    let big: Vec<u8> = (0..64 * 1024 * 1024)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u8
        })
        .collect();
    std::fs::write(local.path().join("big.bin"), big).unwrap();
    let dir = scratch(&sshd);
    let end = Downloads::uploading(vec![local.path().join("big.bin")]);
    let mut shell = Shell::open(&sshd, end).await;

    shell.type_line(&format!("cd {dir} && trz"));
    shell
        .wait_for(|text| text.contains("big.bin") && text.contains('%'))
        .await;
    shell.press(b"\x03");
    shell.wait_for(|text| prompt_after(text, "Stopped")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;
    assert_no_protocol("the screen", &shell.text());
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

/// Whether the screen shows a shell prompt after the line holding `marker`
/// (keys typed before it may be discarded by the program ending).
fn prompt_after(text: &str, marker: &str) -> bool {
    text.split_once(marker).is_some_and(|(_, rest)| {
        rest.lines()
            .skip(1)
            .any(|line| line.trim_end().ends_with('$'))
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn transfers_work_inside_tmux() {
    // On GitHub's runners tmux sometimes never draws at all (a blank screen
    // until the wait times out); it passes reliably elsewhere. Run it locally.
    if std::env::var_os("GITHUB_ACTIONS").is_some() {
        eprintln!("skipped on CI: tmux does not reliably draw on the runners");
        return;
    }
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    std::fs::write(local.path().join("up.bin"), bytes()).unwrap();
    let end = Arc::new(Downloads {
        uploads: Some(vec![local.path().join("up.bin")]),
        ..Downloads::accepting(folder.path())
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;
    // tmux shows at most ten characters of a session name.
    let session = format!("itt{}", &uuid::Uuid::new_v4().simple().to_string()[..6]);

    shell.type_line(&format!("tmux -f /dev/null new-session -s {session}"));
    shell
        .wait_for(|text| text.contains(&format!("[{session}")) && text.starts_with("tester@ssh:~$"))
        .await;
    // The pane's shell takes keys once tmux is done asking the terminal,
    // which can take a while on a slow machine: ask until it answers.
    let mut answered = false;
    for attempt in 0..10 {
        shell.type_line(&format!("echo ready-$((40+{attempt}))"));
        let answer = format!("ready-{}", 40 + attempt);
        if shell
            .wait_within(Duration::from_secs(3), |text| text.contains(&answer))
            .await
        {
            answered = true;
            break;
        }
    }
    assert!(
        answered,
        "the shell in tmux never answered:\n{}",
        shell.text()
    );
    shell.type_line(&format!("cd {dir} && tsz numbers.txt"));
    shell
        .wait_for(|text| prompt_after(text, "Saved 1 file"))
        .await;
    shell.type_line("clear; trz");
    shell.wait_for(|text| prompt_after(text, "- up.bin")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(names(folder.path()), ["numbers.txt"]);
    assert_eq!(
        std::fs::read(folder.path().join("numbers.txt")).unwrap(),
        numbers()
    );
    let sum = sshd.run_as_tester(&format!("md5sum < {dir}/up.bin"));
    assert_eq!(
        sum.split_whitespace().next(),
        Some(md5_hex(&bytes()).as_str())
    );
    assert_no_protocol("the screen", &shell.text());
    assert_no_protocol("the output", &String::from_utf8_lossy(&shell.output));
    sshd.run_as_tester(&format!("tmux kill-session -t {session}; rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn transfers_work_through_ssh_typed_on_a_jump_host() {
    let Some(sshd) = support::sshd(Service::Jump) else {
        return;
    };
    let folder = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    std::fs::write(local.path().join("up.bin"), bytes()).unwrap();
    let end = Arc::new(Downloads {
        uploads: Some(vec![local.path().join("up.bin")]),
        ..Downloads::accepting(folder.path())
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(
        "ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null tester@internal",
    );
    shell.wait_for(|text| text.contains("password:")).await;
    shell.type_line(support::PASSWORD);
    shell
        .wait_for(|text| text.contains("tester@internal:~$"))
        .await;
    shell
        .type_line("cd \"$(mktemp -d)\" && seq 1 300000 > numbers.txt && clear && tsz numbers.txt");
    shell
        .wait_for(|text| prompt_after(text, "Saved 1 file"))
        .await;
    shell.type_line("clear; trz && md5sum < up.bin && hostname");
    shell
        .wait_for(|text| text.contains(&md5_hex(&bytes())))
        .await;
    shell.wait_for(|text| text.contains("\ninternal")).await;

    assert_eq!(names(folder.path()), ["numbers.txt"]);
    assert_eq!(
        std::fs::read(folder.path().join("numbers.txt")).unwrap(),
        numbers()
    );
    assert_no_protocol("the screen", &shell.text());
    assert_no_protocol("the output", &String::from_utf8_lossy(&shell.output));
    shell.type_line("rm -rf \"$PWD\"; exit");
    shell.wait_for(|text| text.contains("tester@jump:~$")).await;
}

// `rz` / `sz` (ZMODEM, ADR 0007).

/// What ZMODEM puts on the wire; none of it may reach the screen.
fn assert_no_zmodem(what: &str, text: &str) {
    for marker in ["\u{18}", "**B0", "B00000", "B0100"] {
        assert!(
            !text.contains(marker),
            "{what} shows {marker:?}:\n{text}\n{text:?}"
        );
    }
    // What `sz` prints before its first header (a typed `rz` is `rz\r\n`).
    let sz_line = text
        .match_indices("rz\r")
        .any(|(at, _)| !text[at + 3..].starts_with('\n'));
    assert!(!sz_line, "{what} shows sz's rz line:\n{text}\n{text:?}");
}

/// The ZMODEM test files: every byte value, line breaks before `~` (an
/// `ssh` escape), an empty file and a Chinese name.
fn zmodem_files() -> Vec<(&'static str, Vec<u8>)> {
    vec![
        ("numbers.txt", numbers()),
        ("bytes.bin", bytes()),
        ("tilde.bin", b"a\n~.b\n~~c\r\n~?\n~".repeat(500)),
        ("empty", Vec::new()),
        ("文件.txt", "中文\n".as_bytes().to_vec()),
    ]
}

/// The ZMODEM test files in a new scratch folder on the server.
fn remote_zmodem_files(sshd: &Sshd) -> String {
    let dir = remote_files(sshd);
    sshd.run_as_tester(&format!(
        "set -e; cd {dir}; for i in $(seq 1 500); do printf 'a\\n~.b\\n~~c\\r\\n~?\\n~'; done > tilde.bin; \
         printf '中文\\n' > 文件.txt"
    ));
    dir
}

fn local_zmodem_files(dir: &Path) -> Vec<PathBuf> {
    zmodem_files()
        .into_iter()
        .map(|(name, data)| {
            let path = dir.join(name);
            std::fs::write(&path, data).unwrap();
            path
        })
        .collect()
}

/// `md5sum` of `names` in the server folder `dir`, one per line.
fn remote_sums(sshd: &Sshd, dir: &str, names: &[&str]) -> Vec<String> {
    names
        .iter()
        .map(|name| {
            let sum = sshd.run_as_tester(&format!("md5sum < '{dir}/{name}'"));
            sum.split_whitespace().next().unwrap_or_default().to_owned()
        })
        .collect()
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut state = 0x2545_f491_4f6c_dd1du64;
    (0..len)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u8
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sz_downloads_files_byte_for_byte_and_shows_only_progress() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_zmodem_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    // A file already there is kept, whatever `sz -y` asks; the download
    // gets a free name.
    std::fs::write(folder.path().join("empty"), b"keep me").unwrap();
    let end = Downloads::saving_to(folder.path());
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!(
        "cd {dir} && sz -y numbers.txt bytes.bin tilde.bin empty 文件.txt"
    ));
    shell
        .wait_for(|text| prompt_after(text, "- 文件.txt"))
        .await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(end.offered.load(Ordering::SeqCst), 1);
    assert_eq!(end.asked.load(Ordering::SeqCst), 1);
    assert_eq!(*end.running.lock().unwrap(), [true, false]);
    assert_eq!(
        names(folder.path()),
        [
            "bytes.bin",
            "empty",
            "empty (1)",
            "numbers.txt",
            "tilde.bin",
            "文件.txt"
        ]
    );
    for (name, data) in zmodem_files() {
        let saved = if name == "empty" { "empty (1)" } else { name };
        assert_eq!(
            std::fs::read(folder.path().join(saved)).unwrap(),
            data,
            "{name}"
        );
    }
    assert_eq!(
        std::fs::read(folder.path().join("empty")).unwrap(),
        b"keep me"
    );
    assert!(shell.text().contains("Saved 5 files"), "{}", shell.text());
    assert_no_zmodem("the screen", &shell.text());
    assert_no_zmodem("the output", &String::from_utf8_lossy(&shell.output));
    let (log, recording) = shell.finish();
    assert_no_zmodem("the log", &log);
    assert_no_zmodem("the Recording", &recording);
    assert!(log.contains("after-42"), "{log}");
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rz_uploads_files_byte_for_byte_and_the_host_decides_name_clashes() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let local = tempfile::tempdir().unwrap();
    let paths = local_zmodem_files(local.path());
    let dir = scratch(&sshd);
    // `rz` keeps a file of the same name: the upload's is skipped.
    sshd.run_as_tester(&format!("echo keep > {dir}/empty"));
    let end = Downloads::uploading(paths);
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("cd {dir} && rz"));
    shell
        .wait_for(|text| prompt_after(text, "- 文件.txt"))
        .await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_eq!(*end.upload_questions.lock().unwrap(), [false]);
    assert_eq!(*end.running.lock().unwrap(), [true, false]);
    assert!(shell.text().contains("Sent 4 items"), "{}", shell.text());
    assert!(shell.text().contains("Skipped by the Host: empty"));
    let names: Vec<&str> = zmodem_files().iter().map(|(name, _)| *name).collect();
    let expected: Vec<String> = zmodem_files()
        .iter()
        .map(|(name, data)| {
            if *name == "empty" {
                md5_hex(b"keep\n")
            } else {
                md5_hex(data)
            }
        })
        .collect();
    assert_eq!(remote_sums(&sshd, &dir, &names), expected);
    assert_no_zmodem("the screen", &shell.text());
    assert_no_zmodem("the output", &String::from_utf8_lossy(&shell.output));
    let (log, recording) = shell.finish();
    assert_no_zmodem("the log", &log);
    assert_no_zmodem("the Recording", &recording);

    // `rz -y` replaces it.
    let end = Downloads::uploading(vec![local.path().join("empty")]);
    let mut shell = Shell::open(&sshd, end).await;
    shell.type_line(&format!("cd {dir} && rz -y"));
    shell.wait_for(|text| prompt_after(text, "- empty")).await;
    assert_eq!(remote_sums(&sshd, &dir, &["empty"]), [md5_hex(b"")]);
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ctrl_c_stops_sz_and_the_terminal_shows_a_clean_prompt() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = scratch(&sshd);
    sshd.run_as_tester(&format!("head -c 100000000 /dev/urandom > {dir}/big.bin"));
    let folder = tempfile::tempdir().unwrap();
    let end = Downloads::saving_to(folder.path());
    let mut shell = Shell::open(&sshd, end).await;

    shell.type_line(&format!("sz {dir}/big.bin"));
    shell
        .wait_for(|text| text.contains("big.bin") && text.contains('%'))
        .await;
    shell.press(b"\x03");
    shell.wait_for(|text| prompt_after(text, "Stopped")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert!(
        names(folder.path()).is_empty(),
        "{:?}",
        names(folder.path())
    );
    assert_no_zmodem("the screen", &shell.text());
    assert_no_zmodem("the output", &String::from_utf8_lossy(&shell.output));
    let (log, _) = shell.finish();
    assert_no_zmodem("the log", &log);
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ctrl_c_stops_rz_and_the_terminal_shows_a_clean_prompt() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let local = tempfile::tempdir().unwrap();
    std::fs::write(local.path().join("big.bin"), random_bytes(64 * 1024 * 1024)).unwrap();
    let dir = scratch(&sshd);
    let end = Downloads::uploading(vec![local.path().join("big.bin")]);
    let mut shell = Shell::open(&sshd, end).await;

    shell.type_line(&format!("cd {dir} && rz"));
    shell
        .wait_for(|text| text.contains("big.bin") && text.contains('%'))
        .await;
    shell.press(b"\x03");
    shell.wait_for(|text| prompt_after(text, "Stopped")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    assert_no_zmodem("the screen", &shell.text());
    assert_no_zmodem("the output", &String::from_utf8_lossy(&shell.output));
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_declined_sz_is_cancelled_and_the_shell_goes_on() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_zmodem_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    let end = Arc::new(Downloads {
        answer: Some(DownloadAnswer::Decline),
        ..Downloads::accepting(folder.path())
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(&format!("sz {dir}/numbers.txt; echo shown-$((40+2))"));
    shell.wait_for(|text| text.contains("shown-42")).await;
    shell.type_line("echo after-$((40+2))");
    shell.wait_for(|text| text.contains("after-42")).await;

    // The raw output too, escaped, so a failure shows the bytes that came.
    let raw = format!("{:?}", String::from_utf8_lossy(&shell.output));
    assert!(
        shell.text().contains("Cancelled"),
        "{}\n{raw}",
        shell.text()
    );
    assert_eq!(end.offered.load(Ordering::SeqCst), 1, "{raw}");
    assert_eq!(end.asked.load(Ordering::SeqCst), 0);
    assert!(names(folder.path()).is_empty());
    assert_no_zmodem("the screen", &shell.text());
    assert_no_zmodem("the output", &String::from_utf8_lossy(&shell.output));
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rz_and_sz_work_through_ssh_typed_on_a_jump_host() {
    let Some(sshd) = support::sshd(Service::Jump) else {
        return;
    };
    let folder = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    let paths = local_zmodem_files(local.path());
    let end = Arc::new(Downloads {
        uploads: Some(paths),
        ..Downloads::accepting(folder.path())
    });
    let mut shell = Shell::open(&sshd, end.clone()).await;

    shell.type_line(
        "ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null tester@internal",
    );
    shell.wait_for(|text| text.contains("password:")).await;
    shell.type_line(support::PASSWORD);
    shell
        .wait_for(|text| text.contains("tester@internal:~$"))
        .await;
    shell.type_line("cd \"$(mktemp -d)\" && clear && rz");
    shell.wait_for(|text| prompt_after(text, "文件.txt")).await;
    shell.type_line("clear; md5sum * && hostname");
    shell.wait_for(|text| text.contains("\ninternal")).await;
    for (name, data) in zmodem_files() {
        assert!(
            shell
                .text()
                .contains(&format!("{}  {name}", md5_hex(&data))),
            "{name}:\n{}",
            shell.text()
        );
    }
    shell.type_line("clear; sz tilde.bin bytes.bin");
    shell
        .wait_for(|text| prompt_after(text, "Saved 2 files"))
        .await;

    assert_eq!(names(folder.path()), ["bytes.bin", "tilde.bin"]);
    for (name, data) in zmodem_files() {
        if let Ok(saved) = std::fs::read(folder.path().join(name)) {
            assert_eq!(saved, data, "{name}");
        }
    }
    assert_no_zmodem("the screen", &shell.text());
    shell.type_line("rm -rf \"$PWD\"; exit");
    shell.wait_for(|text| text.contains("tester@jump:~$")).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rz_and_sz_keep_bytes_on_a_host_with_another_charset() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let dir = remote_zmodem_files(&sshd);
    let folder = tempfile::tempdir().unwrap();
    let local = tempfile::tempdir().unwrap();
    std::fs::write(local.path().join("up.bin"), bytes()).unwrap();
    let end = Arc::new(Downloads {
        uploads: Some(vec![local.path().join("up.bin")]),
        ..Downloads::accepting(folder.path())
    });
    let mut shell = Shell::open_with(&sshd, end, |host| {
        host.terminal_charset = Some(TerminalCharset::Gbk);
    })
    .await;

    shell.type_line(&format!("cd {dir} && sz bytes.bin"));
    shell
        .wait_for(|text| prompt_after(text, "Saved 1 file"))
        .await;
    shell.type_line("clear; rz");
    shell
        .wait_for(|text| prompt_after(text, "Sent 1 item"))
        .await;

    assert_eq!(
        std::fs::read(folder.path().join("bytes.bin")).unwrap(),
        bytes()
    );
    assert_eq!(remote_sums(&sshd, &dir, &["up.bin"]), [md5_hex(&bytes())]);
    sshd.run_as_tester(&format!("rm -rf {dir}"));
}
