//! Elevated file access (ADR 0005): the Host's `sftp-server` under `sudo`,
//! against the Docker OpenSSH image's sudo users. Skipped without Docker.

mod support;

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use sshastra_core::edit::{EditEvent, Opener, RemoteEditor};
use sshastra_core::files::{self, FsError, FsRegistry, RemoteFs, SftpFs};
use sshastra_core::hosts::{Host, HostAuth, HostId};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::ssh::{
    BoxFuture, Connection, ConnectionManager, HostKeyDecision, HostKeyPrompt, PasswordPrompt,
    Prompter, Secret, SudoPasswordPrompt,
};
use support::{Service, Sshd, NOPASSWD_USER, PASSWORD, SUDO_PASSWORD, SUDO_USER, USER};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Logs in with the fixture password and answers each `sudo` question
/// with the next of `sudo` (`None`: cancel), recording the questions.
struct Answers {
    login: &'static str,
    sudo: Mutex<Vec<Option<&'static str>>>,
    asked: Mutex<Vec<SudoPasswordPrompt>>,
}

impl Answers {
    fn new(login: &'static str, sudo: &[Option<&'static str>]) -> Arc<Self> {
        Arc::new(Self {
            login,
            sudo: Mutex::new(sudo.iter().rev().copied().collect()),
            asked: Mutex::new(Vec::new()),
        })
    }

    fn asked(&self) -> Vec<SudoPasswordPrompt> {
        self.asked.lock().unwrap().clone()
    }
}

impl Prompter for Answers {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::TrustForRun })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(self.login)) })
    }

    fn sudo_password(&self, prompt: SudoPasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        self.asked.lock().unwrap().push(prompt);
        let answer = self
            .sudo
            .lock()
            .unwrap()
            .pop()
            .expect("asked more often than expected");
        // Asking to save changes nothing: the password is never kept.
        Box::pin(async move { answer.map(Secret::saved) })
    }
}

fn host(sshd: &Sshd, user: &str) -> Host {
    Host {
        id: HostId::from(format!("elevated-{user}")),
        name: "elevated".into(),
        tags: Vec::new(),
        icon: None,
        detected_os: None,
        color: None,
        address: sshd.host.clone(),
        port: sshd.port,
        user: user.into(),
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

async fn connect(
    sshd: &Sshd,
    user: &str,
    prompter: Arc<Answers>,
) -> (Arc<Connection>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")));
    let connection = manager.connect(&host(sshd, user), prompter).await.unwrap();
    (connection, dir)
}

async fn elevated(
    sshd: &Sshd,
    user: &str,
    answers: &[Option<&'static str>],
) -> (
    Result<SftpFs, FsError>,
    Arc<Answers>,
    Arc<Connection>,
    tempfile::TempDir,
) {
    let login = if user == SUDO_USER {
        SUDO_PASSWORD
    } else {
        PASSWORD
    };
    let prompter = Answers::new(login, answers);
    let (connection, dir) = connect(sshd, user, Arc::clone(&prompter)).await;
    let fs = connection.open_elevated_sftp(prompter.as_ref()).await;
    (fs, prompter, connection, dir)
}

async fn read(fs: &dyn RemoteFs, path: &str) -> String {
    let mut text = String::new();
    fs.open_read(path)
        .await
        .unwrap()
        .read_to_string(&mut text)
        .await
        .unwrap();
    text
}

#[tokio::test]
async fn without_a_password_reads_and_writes_roots_files() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, prompter, _connection, _dir) = elevated(&sshd, NOPASSWD_USER, &[]).await;
    let fs = fs.unwrap();
    assert!(prompter.asked().is_empty(), "sudo -n needs no password");
    assert!(fs.is_elevated());
    assert_eq!(read(&fs, "/root/secret.txt").await, "root only\n");

    let path = "/root/elevated-nopasswd.txt";
    let mut file = fs.create_write(path).await.unwrap();
    file.write_all(b"written by root\n").await.unwrap();
    file.shutdown().await.unwrap();
    assert_eq!(
        sshd.run_as_root(&format!("stat -c '%U %a' {path}; cat {path}; rm {path}")),
        "root 644\nwritten by root\n"
    );
}

#[tokio::test]
async fn with_the_password_reads_root_only_folders_over_several_sessions() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, prompter, _connection, _dir) =
        elevated(&sshd, SUDO_USER, &[Some(SUDO_PASSWORD)]).await;
    let fs = fs.unwrap();
    let asked = prompter.asked();
    assert_eq!(asked.len(), 1);
    assert_eq!(
        (
            asked[0].user.as_str(),
            asked[0].asked_for.as_str(),
            asked[0].retry
        ),
        (SUDO_USER, SUDO_USER, false)
    );

    let listing = files::browse(&fs, "/root").await.unwrap();
    assert!(listing.entries.iter().any(|e| e.name == "secret.txt"));
    // A scan and an atomic replacement each take a stream of their own
    // from the one sudo'd server: no second password question.
    let (_cancel, cancelled) = tokio::sync::oneshot::channel();
    assert!(fs.folder_size("/root", cancelled).await.unwrap().is_some());
    let dir = "/root/elevated-sudoer";
    fs.create_dir(dir).await.unwrap();
    for (name, text) in [("a", "first"), ("b", "second")] {
        let mut file = fs.create_write(&format!("{dir}/{name}")).await.unwrap();
        file.write_all(text.as_bytes()).await.unwrap();
        file.shutdown().await.unwrap();
    }
    fs.publish_transfer(&format!("{dir}/b"), &format!("{dir}/a"), true)
        .await
        .unwrap();
    assert_eq!(read(&fs, &format!("{dir}/a")).await, "second");
    files::remove_tree(&fs, dir).await.unwrap();
    assert_eq!(prompter.asked().len(), 1);
    assert_eq!(
        sshd.run_as_root(&format!("test -e {dir} || echo gone")),
        "gone\n"
    );
}

#[tokio::test]
async fn commands_run_as_the_login_user_so_an_elevated_session_offers_none() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, _prompter, _connection, _dir) = elevated(&sshd, NOPASSWD_USER, &[]).await;
    let fs = fs.unwrap();
    let capabilities = fs.capabilities();
    assert!(!capabilities.archive && !capabilities.packed);
    assert!(capabilities.rename && capabilities.permissions && capabilities.search);
    assert!(!fs.packed_available().await);
    assert_eq!(
        fs.compress("/root", &["secret.txt".into()], "/root/x.tar.gz")
            .await,
        Err(FsError::ArchiveUnavailable)
    );
}

#[tokio::test]
async fn an_elevated_panel_copies_through_this_computer_as_root() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, _prompter, _connection, _dir) = elevated(&sshd, NOPASSWD_USER, &[]).await;
    let fs = fs.unwrap();
    let dir = format!("/root/elevated-copy-{}", uuid::Uuid::new_v4().simple());
    sshd.run_as_root(&format!(
        "mkdir -p {dir}/tree/sub && printf root-data > {dir}/tree/sub/f && chmod 600 {dir}/tree/sub/f && chmod 710 {dir}/tree"
    ));
    let copied = files::copy_entry(&fs, &format!("{dir}/tree"), &format!("{dir}/copy"))
        .await
        .unwrap();
    assert_eq!(copied, files::CopyRoute::ThroughThisComputer);
    assert_eq!(
        sshd.run_as_root(&format!(
            "stat -c '%U %a' {dir}/copy {dir}/copy/sub/f; cat {dir}/copy/sub/f; ls -A {dir}; rm -rf {dir}"
        )),
        "root 710\nroot 600\nroot-datacopy\ntree\n"
    );
}

#[tokio::test]
async fn three_wrong_passwords_fail_clearly() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let wrong = Some("not-the-password");
    let (fs, prompter, _connection, _dir) =
        elevated(&sshd, SUDO_USER, &[wrong, wrong, wrong]).await;
    assert_eq!(fs.err(), Some(FsError::SudoPasswordIncorrect));
    let retries: Vec<bool> = prompter.asked().iter().map(|p| p.retry).collect();
    assert_eq!(retries, [false, true, true]);
}

#[tokio::test]
async fn a_wrong_password_can_be_corrected() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, prompter, _connection, _dir) =
        elevated(&sshd, SUDO_USER, &[Some("wrong"), Some(SUDO_PASSWORD)]).await;
    assert_eq!(read(&fs.unwrap(), "/root/secret.txt").await, "root only\n");
    assert_eq!(prompter.asked().len(), 2);
}

#[tokio::test]
async fn a_user_sudo_refuses_gets_sudos_reason() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, _prompter, _connection, _dir) = elevated(&sshd, USER, &[Some(PASSWORD)]).await;
    match fs.err() {
        Some(FsError::SudoRefused(output)) => {
            assert!(output.contains("sudoers"), "{output:?}");
            assert!(!output.contains("SSHASTRA-SUDO-"), "{output:?}");
        }
        other => panic!("expected sudoRefused, got {other:?}"),
    }
}

#[tokio::test]
async fn cancelling_the_question_cancels_elevation() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, _prompter, connection, _dir) = elevated(&sshd, SUDO_USER, &[None]).await;
    assert_eq!(fs.err(), Some(FsError::Cancelled));
    // The Connection is untouched: an ordinary session still runs as the user.
    let plain = connection.open_sftp().await.unwrap();
    assert!(!plain.is_elevated());
    assert!(matches!(
        plain.open_read("/root/secret.txt").await.err(),
        Some(FsError::PermissionDenied(_))
    ));
}

/// Agent access opens its own subsystem sessions from the Connection, so an
/// elevated File panel on the same Host lends it nothing.
#[tokio::test]
async fn agent_access_never_uses_an_open_elevated_session() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, _prompter, connection, _dir) = elevated(&sshd, NOPASSWD_USER, &[]).await;
    let elevated = fs.unwrap();
    assert_eq!(read(&elevated, "/root/secret.txt").await, "root only\n");

    let (_keep, cancelled) = tokio::sync::oneshot::channel();
    assert!(matches!(
        SftpFs::agent_read(&connection, "/root/secret.txt", cancelled).await,
        Err(FsError::PermissionDenied(_))
    ));
    let (_keep, cancelled) = tokio::sync::oneshot::channel();
    assert!(matches!(
        SftpFs::agent_list(&connection, "/root", cancelled).await,
        Err(FsError::PermissionDenied(_))
    ));
    // Approved writes go through `Connection::open_sftp`, as the user.
    let writes = connection.open_sftp().await.unwrap();
    assert!(writes.create_write("/root/agent.txt").await.is_err());
    assert_eq!(
        sshd.run_as_root("test -e /root/agent.txt || echo absent"),
        "absent\n"
    );
}

/// Only a session the File panel opened elevated is handed out as one, so
/// nothing (a transfer, an edit) can claim elevation it does not hold.
#[tokio::test]
async fn the_registry_hands_out_only_elevated_sessions_as_elevated() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, _prompter, connection, _dir) = elevated(&sshd, NOPASSWD_USER, &[]).await;
    let registry = FsRegistry::default();
    let plain = registry.insert(Arc::new(connection.open_sftp().await.unwrap()));
    let sudo = registry.insert_elevated(Arc::new(fs.unwrap()));
    assert!(registry.elevated(plain).is_none());
    let session = registry.elevated(sudo).expect("the elevated session");
    assert_eq!(
        read(session.as_ref(), "/root/secret.txt").await,
        "root only\n"
    );
    registry.remove(sudo);
    assert!(registry.elevated(sudo).is_none());
}

/// Opens nothing: the test plays the editor by writing the temp file.
struct NoEditor;

impl Opener for NoEditor {
    fn open(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }

    fn open_application(&self, _: &Path, _: &Path) -> Result<(), String> {
        Ok(())
    }
}

async fn next(rx: &mut tokio::sync::mpsc::UnboundedReceiver<EditEvent>) -> EditEvent {
    tokio::time::timeout(Duration::from_secs(20), rx.recv())
        .await
        .expect("no edit event within 20 s")
        .expect("the edit stopped")
}

/// "Save with sudo": the user's own upload of a root-owned file is refused,
/// one save through a sudo'd session writes it in place, and the file keeps
/// its owner, group and mode.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_remote_edit_saves_with_sudo_keeping_owner_and_mode() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let path = format!("/etc/sshastra-edit-{}.conf", uuid::Uuid::new_v4().simple());
    sshd.run_as_root(&format!(
        "printf 'port = 80\\n' > {path} && chown root:adm {path} && chmod 664 {path}"
    ));
    let prompter = Answers::new(SUDO_PASSWORD, &[Some(SUDO_PASSWORD)]);
    let (connection, dir) = connect(&sshd, SUDO_USER, Arc::clone(&prompter)).await;
    let editor = RemoteEditor::new(dir.path().join("edit"), Arc::new(NoEditor))
        .with_debounce(Duration::from_millis(100));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let user: Arc<dyn RemoteFs> = Arc::new(connection.open_sftp().await.unwrap());
    let id = editor
        .open(
            user,
            &HostId::from("sudo-edit".to_owned()),
            &path,
            move |e| {
                let _ = tx.send(e);
            },
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::write(editor.local_path(id).unwrap(), "port = 8080\n").unwrap();
    assert_eq!(next(&mut rx).await, EditEvent::Uploading);
    match next(&mut rx).await {
        EditEvent::UploadFailed { kind, .. } => assert_eq!(kind, "permissionDenied"),
        other => panic!("expected uploadFailed, got {other:?}"),
    }

    let elevated = connection
        .open_elevated_sftp(prompter.as_ref())
        .await
        .unwrap();
    editor
        .save_elevated(id, Arc::new(elevated), Arc::new(connection.sudoers_check()))
        .await
        .unwrap();
    assert_eq!(next(&mut rx).await, EditEvent::Uploading);
    assert_eq!(next(&mut rx).await, EditEvent::Uploaded);
    assert_eq!(
        sshd.run_as_root(&format!("stat -c '%U:%G %a' {path}; cat {path}; rm {path}")),
        "root:adm 664\nport = 8080\n"
    );
    assert_eq!(prompter.asked().len(), 1);
    // The password reached sudo only: nothing the edit keeps holds it.
    let mut dirs = vec![dir.path().to_owned()];
    while let Some(next_dir) = dirs.pop() {
        for entry in std::fs::read_dir(next_dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                dirs.push(path);
            } else {
                let bytes = std::fs::read(&path).unwrap();
                assert!(
                    !String::from_utf8_lossy(&bytes).contains(SUDO_PASSWORD),
                    "{path:?} holds the sudo password"
                );
            }
        }
    }
}

/// A sudoers file is checked with `visudo` before an elevated save: a bad
/// one leaves the file as it was and reports visudo's output; a good one
/// replaces it with the original's owner, group and mode, leaving nothing
/// behind.
#[tokio::test(flavor = "multi_thread")]
async fn a_sudoers_file_is_replaced_only_once_visudo_accepts_it() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let name = format!("sshastra-check-{}", uuid::Uuid::new_v4().simple());
    let path = format!("/etc/sudoers.d/{name}");
    sshd.run_as_root(&format!(
        "printf '# original\\n' > {path} && chown root:root {path} && chmod 440 {path}"
    ));
    let (fs, _prompter, connection, _dir) =
        elevated(&sshd, SUDO_USER, &[Some(SUDO_PASSWORD)]).await;
    let fs = fs.unwrap();
    let check = connection.sudoers_check();

    match files::save_as_root(&fs, &check, &path, b"sudoer ALL=(ALL\n").await {
        Err(FsError::SudoersInvalid(output)) => {
            assert!(output.contains("syntax error"), "{output:?}");
        }
        other => panic!("expected sudoersInvalid, got {other:?}"),
    }
    assert_eq!(
        sshd.run_as_root(&format!("stat -c '%U:%G %a' {path}; cat {path}")),
        "root:root 440\n# original\n"
    );

    let valid = "# checked\nDefaults:sudoer !lecture\n";
    files::save_as_root(&fs, &check, &path, valid.as_bytes())
        .await
        .unwrap();
    assert_eq!(
        sshd.run_as_root(&format!(
            "stat -c '%U:%G %a' {path}; cat {path}; rm {path}; \
             ls -A /etc/sudoers.d | grep -c sshastra- ; \
             ls -A /home/{SUDO_USER}/.sshastra-sudoers | wc -l"
        )),
        format!("root:root 440\n{valid}0\n0\n")
    );
}

/// Commands would run as the login user, who cannot read root's files: an
/// elevated panel works out checksums and folder sizes as root through its
/// own session, and names and free space come from the same server.
#[tokio::test]
async fn an_elevated_panel_reads_roots_files_for_their_properties() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let (fs, _prompter, _connection, _dir) = elevated(&sshd, NOPASSWD_USER, &[]).await;
    let fs = fs.unwrap();
    let dir = format!(
        "/root/elevated-properties-{}",
        uuid::Uuid::new_v4().simple()
    );
    let expected = sshd.run_as_root(&format!(
        "mkdir -p {dir}/sub && printf 'root data' > {dir}/sub/f && chmod 700 {dir} && \
         sha256sum < {dir}/sub/f | cut -d' ' -f1"
    ));
    let (_cancel, cancelled) = tokio::sync::oneshot::channel();
    assert_eq!(
        fs.checksum(&format!("{dir}/sub/f"), cancelled).await,
        Ok(Some(files::FileChecksum {
            sha256: expected.trim().to_owned(),
            computed_by: files::ComputedBy::ThisComputer,
        }))
    );
    let (_cancel, cancelled) = tokio::sync::oneshot::channel();
    assert_eq!(fs.folder_size(&dir, cancelled).await, Ok(Some(9)));
    assert_eq!(
        fs.owner_names(Some(0), Some(0)).await,
        Ok(files::OwnerNames {
            user: Some("root".into()),
            group: Some("root".into()),
        })
    );
    assert!(fs.disk_space(&dir).await.unwrap().is_some());
    sshd.run_as_root(&format!("rm -rf {dir}"));
}
