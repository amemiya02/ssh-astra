//! Key sign-in setup (`ssh::key_setup`) against an SSH server in this
//! process, whose commands run in the local `sh` with a temp folder as home
//! and which takes only the keys in that home's `authorized_keys`. These
//! tests skip where there is no `sh`. One more runs against a real OpenSSH
//! server in Docker (see `support`).

mod support;

use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use russh::keys::ssh_key::{Certificate, LineEnding, PrivateKey};
use russh::keys::{key::safe_rng, Algorithm, HashAlg, PublicKey, PublicKeyBase64};
use russh::server::{self, Auth, Msg, Session};
use russh::{Channel, ChannelId, MethodKind, MethodSet};
use sshastra_core::credentials::{CredentialKind, CredentialVault, MemoryVault};
use sshastra_core::hosts::{Host, HostAuth, HostId, HostStore, HostStoreError};
use sshastra_core::known_hosts::KnownHosts;
use sshastra_core::proxy::{HostProxy, ProxyConfig, ProxyKind};
use sshastra_core::ssh::key_setup::{KeyInstall, KeySetupError, KeySignIn};
use sshastra_core::ssh::{
    BoxFuture, ConnectError, Connection, ConnectionManager, ConnectionSettings, HostKeyDecision,
    HostKeyPrompt, KeyboardInteractivePrompt, PassphrasePrompt, PasswordPrompt, Prompter, Secret,
};
use sshastra_core::ssh_keys::{KeyFolder, LocalSshKey, NewSshKey, SshKeyKind};
use support::Service;
use tokio::net::{TcpListener, TcpStream};
use zeroize::Zeroizing;

const USER: &str = "me";
const PASSWORD: &str = "a test password";
const PASSPHRASE: &str = "a test passphrase";

/// What the server makes of a key in `authorized_keys`.
#[derive(Clone, Copy, PartialEq)]
enum Keys {
    Accept,
    /// It wants a code as well.
    AndCode,
    Ignore,
    /// It lets anyone in without asking, but takes no key.
    NotNeeded,
}

/// What answers a command.
#[derive(Clone, Copy)]
enum Shell {
    /// The local `sh`, after printing this.
    Posix(&'static str),
    /// Something that is no shell: its output and exit status, if any.
    Other(&'static str, Option<u32>),
    Refused,
}

struct Server {
    home: PathBuf,
    keys: Keys,
    shell: Shell,
    /// The methods clients tried to sign in with, in order.
    tried: Mutex<Vec<&'static str>>,
    /// Connections open now.
    open: AtomicUsize,
}

impl Server {
    /// Starts one for `home` and returns it with its port.
    async fn start(home: &Path, keys: Keys, shell: Shell) -> (Arc<Self>, u16) {
        let server = Arc::new(Self {
            home: home.to_owned(),
            keys,
            shell,
            tried: Mutex::default(),
            open: AtomicUsize::new(0),
        });
        let config = Arc::new(server::Config {
            keys: vec![PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap()],
            auth_rejection_time: Duration::ZERO,
            ..Default::default()
        });
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let state = Arc::clone(&server);
        tokio::spawn(async move {
            while let Ok((stream, _)) = socket.accept().await {
                let config = Arc::clone(&config);
                state.open.fetch_add(1, Ordering::SeqCst);
                let session = ServerSession(Arc::clone(&state));
                tokio::spawn(async move {
                    if let Ok(session) = server::run_stream(config, stream, session).await {
                        let _ = session.await;
                    }
                });
            }
        });
        (server, port)
    }

    fn try_with(&self, method: &'static str) {
        self.tried.lock().unwrap().push(method);
    }

    fn take_tried(&self) -> Vec<&'static str> {
        std::mem::take(&mut self.tried.lock().unwrap())
    }

    fn authorizes(&self, key: &PublicKey) -> bool {
        let blob = key.public_key_base64();
        fs::read(authorized_keys(&self.home)).is_ok_and(|bytes| {
            String::from_utf8_lossy(&bytes)
                .lines()
                .any(|line| !line.trim_start().starts_with('#') && line.contains(&blob))
        })
    }

    /// Waits until `count` Connections are open.
    async fn wait_for_open(&self, count: usize) {
        let settled = async {
            while self.open.load(Ordering::SeqCst) != count {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), settled)
            .await
            .unwrap_or_else(|_| panic!("{} open", self.open.load(Ordering::SeqCst)));
    }
}

struct ServerSession(Arc<Server>);

impl Drop for ServerSession {
    fn drop(&mut self) {
        self.0.open.fetch_sub(1, Ordering::SeqCst);
    }
}

impl server::Handler for ServerSession {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<Auth, Self::Error> {
        self.0.try_with("none");
        Ok(match self.0.keys {
            Keys::NotNeeded => Auth::Accept,
            _ => Auth::reject(),
        })
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        self.0.try_with("password");
        Ok(if (user, password) == (USER, PASSWORD) {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn auth_publickey(
        &mut self,
        _: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        self.0.try_with(match key.algorithm {
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha512),
            } => "publickey rsa-sha2-512",
            _ => "publickey",
        });
        if !self.0.authorizes(key.public_key) {
            return Ok(Auth::reject());
        }
        Ok(match self.0.keys {
            Keys::Accept => Auth::Accept,
            Keys::AndCode => Auth::Reject {
                proceed_with_methods: Some(MethodSet::from(
                    [MethodKind::KeyboardInteractive].as_slice(),
                )),
                partial_success: true,
            },
            Keys::Ignore | Keys::NotNeeded => Auth::reject(),
        })
    }

    async fn auth_openssh_certificate(
        &mut self,
        _: &str,
        _: &Certificate,
    ) -> Result<Auth, Self::Error> {
        self.0.try_with("certificate");
        Ok(Auth::Accept)
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        _: &str,
        _: &str,
        _: Option<server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        self.0.try_with("keyboard-interactive");
        Ok(Auth::reject())
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _: &str,
        _: u32,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        let mut target = TcpStream::connect((host, port as u16)).await?;
        reply.accept().await;
        tokio::spawn(async move {
            let mut tunnel = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut tunnel, &mut target).await;
        });
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        command: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let command = String::from_utf8(command.to_vec()).unwrap();
        let (stdout, stderr, status) = match self.0.shell {
            Shell::Refused => return session.channel_failure(channel),
            Shell::Other(output, status) => (output.into(), Vec::new(), status),
            Shell::Posix(message) => {
                let home = self.0.home.clone();
                let output = tokio::task::spawn_blocking(move || run_in_sh(&command, &home))
                    .await
                    .unwrap();
                let stdout = [message.as_bytes(), &output.stdout].concat();
                (
                    stdout,
                    output.stderr,
                    output.status.code().map(|c| c as u32),
                )
            }
        };
        session.channel_success(channel)?;
        let client = session.handle();
        tokio::spawn(async move {
            let _ = client.data(channel, stdout).await;
            let _ = client.extended_data(channel, 1, stderr).await;
            if let Some(status) = status {
                let _ = client.exit_status_request(channel, status).await;
            }
            let _ = client.eof(channel).await;
            let _ = client.close(channel).await;
        });
        Ok(())
    }
}

/// `path` as MSYS programs also understand it.
fn for_sh(path: &Path) -> String {
    path.to_str().unwrap().replace('\\', "/")
}

/// Runs `command` as a login shell would, from a file so that no program's
/// command line rules change it on the way.
fn run_in_sh(command: &str, home: &Path) -> Output {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("command");
    fs::write(&script, command).unwrap();
    Command::new("sh")
        .arg(for_sh(&script))
        .env("HOME", for_sh(home))
        .current_dir(dir.path())
        .output()
        .unwrap()
}

/// Whether the local `sh` can run the script; says so once if not.
fn has_sh() -> bool {
    static HAS_SH: OnceLock<bool> = OnceLock::new();
    *HAS_SH.get_or_init(|| {
        let tools = "for tool in grep head id mkdir tail; do command -v $tool || exit 1; done";
        let found = Command::new("sh")
            .args(["-c", tools])
            .output()
            .is_ok_and(|output| output.status.success());
        if !found {
            eprintln!("skipping: no sh with grep, head, id, mkdir and tail on this computer");
        }
        found
    })
}

fn authorized_keys(home: &Path) -> PathBuf {
    home.join(".ssh/authorized_keys")
}

/// Trusts every host key, types [`PASSWORD`], then passphrases from a list
/// (none left: cancels), and records the questions.
#[derive(Default)]
struct Answers {
    passphrases: Mutex<VecDeque<&'static str>>,
    asked: Mutex<Vec<String>>,
}

impl Answers {
    fn with_passphrases(passphrases: &[&'static str]) -> Arc<Self> {
        Arc::new(Self {
            passphrases: Mutex::new(passphrases.iter().copied().collect()),
            ..Self::default()
        })
    }

    fn ask(&self, question: String) {
        self.asked.lock().unwrap().push(question);
    }

    fn take_asked(&self) -> Vec<String> {
        std::mem::take(&mut self.asked.lock().unwrap())
    }
}

impl Prompter for Answers {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::SaveAndTrust })
    }

    fn password(&self, prompt: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        self.ask(format!("password {}", prompt.user));
        Box::pin(async { Some(Secret::new(PASSWORD)) })
    }

    fn passphrase(&self, prompt: PassphrasePrompt) -> BoxFuture<'_, Option<Secret>> {
        let file = prompt.key_path.file_name().unwrap().to_string_lossy();
        self.ask(format!("passphrase {file} can_save={}", prompt.can_save));
        let answer = self.passphrases.lock().unwrap().pop_front();
        Box::pin(async move { answer.map(Secret::new) })
    }

    fn keyboard_interactive(
        &self,
        _: KeyboardInteractivePrompt,
    ) -> BoxFuture<'_, Option<Vec<String>>> {
        self.ask("keyboard-interactive".into());
        Box::pin(async { None })
    }
}

/// This computer: its `~/.ssh`, known hosts and saved Hosts.
struct Computer {
    dir: tempfile::TempDir,
    manager: ConnectionManager,
    vault: Arc<MemoryVault>,
    hosts: HostStore,
    answers: Arc<Answers>,
}

impl Computer {
    fn new() -> Self {
        Self::answering(Arc::default())
    }

    fn answering(answers: Arc<Answers>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(MemoryVault::default());
        let manager = ConnectionManager::new(KnownHosts::new(dir.path().join("known_hosts")))
            .with_home_dir(dir.path())
            .with_vault(vault.clone());
        Self {
            manager,
            vault,
            hosts: HostStore::open(dir.path().join("hosts.json")).unwrap(),
            answers,
            dir,
        }
    }

    fn save_host(&mut self, name: &str, user: &str, port: u16, jump: Option<&HostId>) -> HostId {
        let draft = serde_json::json!({
            "name": name, "address": "127.0.0.1", "port": port, "user": user,
            "auth": { "type": "password" }, "jumpHost": jump,
        });
        self.hosts
            .create(serde_json::from_value(draft).unwrap(), None)
            .unwrap()
            .id
    }

    fn key(&self, name: &str, passphrase: Option<&str>) -> LocalSshKey {
        KeyFolder::new(self.manager.home_dir().unwrap().join(".ssh"))
            .create(&NewSshKey {
                name: name.into(),
                kind: SshKeyKind::Ed25519,
                comment: "me@desk".into(),
                passphrase: passphrase.map(|p| Zeroizing::new(p.to_owned())),
            })
            .unwrap()
    }

    fn route(&self, id: &HostId) -> (Vec<Host>, Host) {
        let mut hops = self.hosts.jump_chain(id).unwrap();
        let host = hops.pop().unwrap();
        (hops, host)
    }

    async fn connect(&self, id: &HostId) -> Arc<Connection> {
        let (jumps, host) = self.route(id);
        self.manager
            .connect_through(&jumps, &host, self.answers.clone())
            .await
            .unwrap()
    }

    async fn install(
        &self,
        connection: &Connection,
        id: &HostId,
        public_key: &str,
    ) -> Result<KeyInstall, KeySetupError> {
        let (jumps, host) = self.route(id);
        self.manager
            .install_public_key(connection, &jumps, &host, public_key)
            .await
    }

    async fn check(&self, id: &HostId, key: &LocalSshKey) -> Result<KeySignIn, ConnectError> {
        let (jumps, host) = self.route(id);
        self.manager
            .check_key(&jumps, &host, (&key.path).into(), self.answers.clone())
            .await
    }
}

/// Installs `public_key` over a password sign-in to a server with `home`.
async fn install_in(
    home: &Path,
    shell: Shell,
    public_key: &str,
) -> Result<KeyInstall, KeySetupError> {
    let (_, port) = Server::start(home, Keys::Accept, shell).await;
    let mut computer = Computer::new();
    let id = computer.save_host("web", USER, port, None);
    let connection = computer.connect(&id).await;
    computer.install(&connection, &id, public_key).await
}

const SH: Shell = Shell::Posix("");

fn public_key(comment: &str) -> String {
    let mut key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    key.set_comment(comment);
    key.public_key().to_openssh().unwrap()
}

/// A port nothing listens on.
async fn closed_port() -> u16 {
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    socket.local_addr().unwrap().port()
}

fn home_with(authorized: &[u8]) -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    fs::create_dir(home.path().join(".ssh")).unwrap();
    fs::write(authorized_keys(home.path()), authorized).unwrap();
    home
}

#[tokio::test]
async fn an_empty_home_gets_the_key_once() {
    if !has_sh() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let key = public_key("me@desk");
    let added = install_in(home.path(), SH, &key).await.unwrap();
    assert_eq!(added, KeyInstall::Added);
    let file = authorized_keys(home.path());
    assert_eq!(fs::read_to_string(&file).unwrap(), format!("{key}\n"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&home.path().join(".ssh")), 0o700);
        assert_eq!(mode(&file), 0o600);
    }

    let again = install_in(home.path(), SH, &key).await.unwrap();
    assert_eq!(again, KeyInstall::AlreadyPresent);
    assert_eq!(fs::read_to_string(&file).unwrap(), format!("{key}\n"));
}

#[tokio::test]
async fn existing_lines_stay_and_an_unfinished_one_is_not_run_into() {
    if !has_sh() {
        return;
    }
    let (key, other) = (public_key("me@desk"), public_key("other"));
    // The first comment is Latin-1, which is not UTF-8.
    let finished = [b"# caf\xe9\n".as_slice(), other.as_bytes(), b"\n"].concat();
    let unfinished = &finished[..finished.len() - 1];
    for existing in [&finished[..], unfinished] {
        let home = home_with(existing);
        let file = authorized_keys(home.path());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        }
        let added = install_in(home.path(), SH, &key).await.unwrap();
        assert_eq!(added, KeyInstall::Added);
        let expected = [&finished[..], key.as_bytes(), b"\n"].concat();
        assert_eq!(fs::read(&file).unwrap(), expected);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o644);
        }
    }
}

/// The server goes by the first line, so another one would change nothing.
#[tokio::test]
async fn a_key_listed_already_is_not_added_and_options_before_it_are_reported() {
    if !has_sh() {
        return;
    }
    let key = public_key("me@desk");
    let (bare, _) = key.rsplit_once(' ').unwrap();
    let plain = format!("  {bare} the laptop");
    let limited = format!("  no-pty,command=\"echo \\\"hi\\\"\" {bare} the laptop");
    let authority = format!("cert-authority {bare}");
    for (lines, is_limited) in [
        (format!("# caf\u{e9}\n{plain}"), false),
        (format!("{plain}\n{limited}\n"), false),
        (limited.clone(), true),
        (format!("{limited}\n{plain}\n"), true),
        (authority, true),
    ] {
        let home = home_with(lines.as_bytes());
        let found = install_in(home.path(), SH, &key).await;
        match found {
            Ok(KeyInstall::AlreadyPresent) if !is_limited => {}
            Err(KeySetupError::Limited) if is_limited => {}
            other => panic!("{lines}: {other:?}"),
        }
        let after = fs::read_to_string(authorized_keys(home.path())).unwrap();
        assert_eq!(after, lines);
    }
}

/// The error names the Host to disconnect: the edited one.
#[tokio::test]
async fn a_connection_from_before_an_edit_of_the_host_takes_no_key() {
    let jump_home = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let (_, jump_port) = Server::start(jump_home.path(), Keys::Accept, SH).await;
    let (_, port) = Server::start(home.path(), Keys::Accept, SH).await;
    let mut computer = Computer::new();
    let jump_id = computer.save_host("bastion", USER, jump_port, None);
    let other_id = computer.save_host("other", USER, jump_port, None);
    let direct = computer.save_host("web", USER, port, None);
    let behind = computer.save_host("db", USER, port, Some(&jump_id));
    let key = public_key("me@desk");
    let (_, bastion) = computer.route(&jump_id);
    let (_, other) = computer.route(&other_id);
    let edited = |host: &Host, edit: fn(&mut Host)| {
        let mut host = host.clone();
        edit(&mut host);
        host
    };
    let user: fn(&mut Host) = |host| host.user = "deploy".into();
    let port: fn(&mut Host) = |host| host.port += 1;
    let address: fn(&mut Host) = |host| host.address = "::1".into();
    let command: fn(&mut Host) = |host| {
        host.proxy = HostProxy::ProxyCommand("ssh -W %h:%p staging".into());
    };

    let to_web = computer.connect(&direct).await;
    let (_, web) = computer.route(&direct);
    let to_db = computer.connect(&behind).await;
    let (_, db) = computer.route(&behind);
    let changed = [
        (&to_web, vec![], edited(&web, user), "web"),
        (&to_web, vec![], edited(&web, port), "web"),
        (&to_web, vec![], edited(&web, address), "web"),
        (&to_web, vec![], edited(&web, command), "web"),
        (&to_web, vec![bastion.clone()], web.clone(), "web"),
        (&to_db, vec![bastion.clone()], edited(&db, user), "db"),
        (&to_db, vec![], db.clone(), "db"),
        (&to_db, vec![other], db.clone(), "db"),
        (&to_db, vec![edited(&bastion, user)], db.clone(), "bastion"),
        (
            &to_db,
            vec![edited(&bastion, command)],
            db.clone(),
            "bastion",
        ),
    ];
    for (connection, jumps, host, outdated) in changed {
        let result = computer
            .manager
            .install_public_key(connection, &jumps, &host, &key)
            .await;
        match result {
            Err(KeySetupError::OtherTarget { host }) => assert_eq!(host, outdated),
            other => panic!("{outdated}: {other:?}"),
        }
    }
    assert!(!home.path().join(".ssh").exists());

    if has_sh() {
        for (connection, id) in [(&to_web, &direct), (&to_db, &behind)] {
            let added = computer.install(connection, id, &key).await;
            assert_eq!(added.unwrap(), KeyInstall::Added);
            fs::remove_dir_all(home.path().join(".ssh")).unwrap();
        }
        // Behind a Jump host the target's own proxy is not used.
        let added = computer
            .manager
            .install_public_key(&to_db, &[bastion], &edited(&db, command), &key)
            .await;
        assert_eq!(added.unwrap(), KeyInstall::Added);
    }

    // The proxy of every Host changed: "web" would be dialed another way.
    computer.manager.apply_settings(&ConnectionSettings {
        proxy: Some(ProxyConfig {
            kind: ProxyKind::Socks5,
            address: "127.0.0.1".into(),
            port: 1080,
            username: None,
        }),
        ..Default::default()
    });
    let result = computer.install(&to_web, &direct, &key).await;
    assert!(
        matches!(&result, Err(KeySetupError::OtherTarget { host }) if host == "web"),
        "{result:?}"
    );
}

#[tokio::test]
async fn a_key_in_a_comment_line_is_not_there_yet() {
    if !has_sh() {
        return;
    }
    let key = public_key("me@desk");
    let comments = format!("#{key}\n \t# {key}\n");
    let home = home_with(comments.as_bytes());
    let added = install_in(home.path(), SH, &key).await.unwrap();
    assert_eq!(added, KeyInstall::Added);
    let after = fs::read_to_string(authorized_keys(home.path())).unwrap();
    assert_eq!(after, format!("{comments}{key}\n"));
}

#[tokio::test]
async fn a_symlinked_file_stays_a_link_and_its_target_gets_the_key() {
    if !has_sh() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let target = home.path().join("dotfiles-keys");
    fs::write(&target, "").unwrap();
    fs::create_dir(home.path().join(".ssh")).unwrap();
    let link = authorized_keys(home.path());
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&target, &link);
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_file(&target, &link);
    if let Err(error) = linked {
        eprintln!("skipping: this user cannot make symlinks ({error})");
        return;
    }
    let key = public_key("me@desk");
    let added = install_in(home.path(), SH, &key).await.unwrap();
    assert_eq!(added, KeyInstall::Added);
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    assert_eq!(fs::read_to_string(&target).unwrap(), format!("{key}\n"));
}

#[tokio::test]
async fn a_home_that_cannot_take_the_key_fails_with_what_the_host_said() {
    if !has_sh() {
        return;
    }
    let key = public_key("me@desk");
    // Neither path can be written, not even by root.
    let ssh_is_a_file = tempfile::tempdir().unwrap();
    fs::write(ssh_is_a_file.path().join(".ssh"), "mine").unwrap();
    let keys_are_a_folder = tempfile::tempdir().unwrap();
    fs::create_dir_all(authorized_keys(keys_are_a_folder.path())).unwrap();
    for home in [&ssh_is_a_file, &keys_are_a_folder] {
        match install_in(home.path(), SH, &key).await {
            Err(KeySetupError::Failed { output }) => assert!(!output.is_empty()),
            other => panic!("{other:?}"),
        }
    }
    let untouched = fs::read_to_string(ssh_is_a_file.path().join(".ssh")).unwrap();
    assert_eq!(untouched, "mine");
}

#[tokio::test]
async fn a_message_at_login_does_not_hide_the_result() {
    if !has_sh() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    // No line break at its end, so the next output continues its line.
    let shell = Shell::Posix("Welcome!\nLast login: today ");
    let added = install_in(home.path(), shell, &public_key("")).await;
    assert_eq!(added.unwrap(), KeyInstall::Added);
}

#[tokio::test]
async fn a_host_without_a_posix_shell_is_unsupported() {
    let home = tempfile::tempdir().unwrap();
    for shell in [
        Shell::Other("'exec' is not recognized as an internal command", Some(1)),
        Shell::Other("% Unknown command", None),
        Shell::Refused,
    ] {
        let result = install_in(home.path(), shell, &public_key("")).await;
        assert!(
            matches!(result, Err(KeySetupError::Unsupported)),
            "{result:?}"
        );
    }
}

#[tokio::test]
async fn a_fresh_key_is_installed_then_signs_in_alone() {
    if !has_sh() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let (server, port) = Server::start(home.path(), Keys::Accept, SH).await;
    let mut computer = Computer::new();
    let id = computer.save_host("web", USER, port, None);
    let key = computer.key("id_web", None);
    let shared = computer.connect(&id).await;
    assert_eq!(computer.answers.take_asked(), ["password me"]);
    assert_eq!(server.take_tried(), ["none", "password"]);

    // Not on the Host yet.
    let before = computer.check(&id, &key).await.unwrap();
    assert_eq!(before, KeySignIn::Refused);

    let public_key = key.public_key.as_deref().unwrap();
    let added = computer.install(&shared, &id, public_key).await.unwrap();
    assert_eq!(added, KeyInstall::Added);
    server.take_tried();
    let after = computer.check(&id, &key).await.unwrap();
    assert_eq!(after, KeySignIn::Accepted);
    assert_eq!(server.take_tried(), ["publickey"]);
    assert!(computer.answers.take_asked().is_empty());
    // Only the Host's own Connection is left, and it still works.
    server.wait_for_open(1).await;
    let again = computer.install(&shared, &id, public_key).await.unwrap();
    assert_eq!(again, KeyInstall::AlreadyPresent);
    drop(shared);
    server.wait_for_open(0).await;

    // Saved, the Host signs in with that key.
    let route = computer.hosts.jump_chain(&id).unwrap();
    computer
        .hosts
        .use_key_file(&id, PathBuf::from(&key.path), &route)
        .unwrap();
    server.take_tried();
    let _connection = computer.connect(&id).await;
    assert_eq!(server.take_tried(), ["none", "publickey"]);
    assert!(computer.answers.take_asked().is_empty());
}

#[tokio::test]
async fn a_server_that_ignores_the_file_refuses_the_key_and_no_password_is_asked() {
    if !has_sh() {
        return;
    }
    for keys in [Keys::Ignore, Keys::NotNeeded] {
        let home = tempfile::tempdir().unwrap();
        let (server, port) = Server::start(home.path(), keys, SH).await;
        let mut computer = Computer::new();
        let id = computer.save_host("web", USER, port, None);
        let key = computer.key("id_web", None);
        let shared = computer.connect(&id).await;
        computer
            .install(&shared, &id, key.public_key.as_deref().unwrap())
            .await
            .unwrap();
        computer.answers.take_asked();
        server.take_tried();

        let answer = computer.check(&id, &key).await.unwrap();
        assert_eq!(answer, KeySignIn::Refused);
        assert_eq!(server.take_tried(), ["publickey"]);
        assert!(computer.answers.take_asked().is_empty());
        server.wait_for_open(1).await;
    }
}

#[tokio::test]
async fn a_server_that_wants_a_code_too_accepts_the_key_and_no_code_is_asked() {
    let key_home = tempfile::tempdir().unwrap();
    let (server, port) = Server::start(key_home.path(), Keys::AndCode, SH).await;
    let mut computer = Computer::new();
    let id = computer.save_host("web", USER, port, None);
    let key = computer.key("id_web", None);
    fs::create_dir(key_home.path().join(".ssh")).unwrap();
    fs::write(
        authorized_keys(key_home.path()),
        key.public_key.as_deref().unwrap(),
    )
    .unwrap();

    let answer = computer.check(&id, &key).await.unwrap();
    assert_eq!(answer, KeySignIn::AcceptedWithMore);
    assert_eq!(server.take_tried(), ["publickey"]);
    assert!(computer.answers.take_asked().is_empty());
    server.wait_for_open(0).await;
}

#[tokio::test]
async fn the_check_asks_for_the_keys_passphrase_and_leaves_saved_credentials_alone() {
    let answers = Answers::with_passphrases(&["wrong", PASSPHRASE]);
    let mut computer = Computer::answering(answers);
    let key = computer.key("id_web", Some(PASSPHRASE));
    let home = home_with(key.public_key.as_deref().unwrap().as_bytes());
    let (server, port) = Server::start(home.path(), Keys::Accept, SH).await;
    let id = computer.save_host("web", USER, port, None);
    // The passphrase of the key the Host used before.
    let saved = [
        (CredentialKind::Password, PASSWORD),
        (CredentialKind::KeyPassphrase, "the old key's"),
    ];
    for (kind, secret) in saved {
        computer.vault.set(&id, kind, secret).unwrap();
    }

    let answer = computer.check(&id, &key).await.unwrap();
    assert_eq!(answer, KeySignIn::Accepted);
    let question = "passphrase id_web can_save=false";
    assert_eq!(computer.answers.take_asked(), [question, question]);
    for (kind, secret) in saved {
        let kept = computer.vault.get(&id, kind).unwrap();
        assert_eq!(kept.as_deref(), Some(secret));
    }

    // Cancelling says nothing about the key.
    let cancelled = computer.check(&id, &key).await;
    assert!(matches!(cancelled, Err(ConnectError::Cancelled)));
    assert_eq!(server.take_tried(), ["publickey"]);
    server.wait_for_open(0).await;
}

/// The check sends no `none` request first, so the server's signature
/// algorithms, which an RSA key needs, may still be on their way.
#[tokio::test]
async fn an_rsa_key_signs_in_alone_with_a_modern_signature() {
    let mut computer = Computer::new();
    let ssh_dir = computer.dir.path().join(".ssh");
    fs::create_dir(&ssh_dir).unwrap();
    fs::copy(support::key("id_rsa"), ssh_dir.join("id_rsa")).unwrap();
    let key = KeyFolder::new(ssh_dir).find("id_rsa").unwrap();
    let home = home_with(key.public_key.as_deref().unwrap().as_bytes());
    let (server, port) = Server::start(home.path(), Keys::Accept, SH).await;
    let id = computer.save_host("web", USER, port, None);

    let answer = computer.check(&id, &key).await.unwrap();
    assert_eq!(answer, KeySignIn::Accepted);
    assert_eq!(server.take_tried(), ["publickey rsa-sha2-512"]);
}

/// A certificate can sign in where the key alone cannot.
#[tokio::test]
async fn the_check_does_not_take_the_keys_certificate_for_the_key() {
    let mut computer = Computer::new();
    let ssh_dir = computer.dir.path().join(".ssh");
    fs::create_dir(&ssh_dir).unwrap();
    let name = "id_ed25519_certificate";
    for file in [name, "id_ed25519_certificate-cert.pub"] {
        fs::copy(support::key(file), ssh_dir.join(file)).unwrap();
    }
    let key = KeyFolder::new(ssh_dir).find(name).unwrap();
    let home = tempfile::tempdir().unwrap();
    let (server, port) = Server::start(home.path(), Keys::Accept, SH).await;
    let id = computer.save_host("web", USER, port, None);

    let answer = computer.check(&id, &key).await.unwrap();
    assert_eq!(answer, KeySignIn::Refused);
    assert_eq!(server.take_tried(), ["publickey"]);

    let route = computer.hosts.jump_chain(&id).unwrap();
    computer
        .hosts
        .use_key_file(&id, (&key.path).into(), &route)
        .unwrap();
    let _connection = computer.connect(&id).await;
    assert_eq!(server.take_tried(), ["none", "certificate"]);
}

#[tokio::test]
async fn a_check_that_cannot_reach_the_server_is_an_error() {
    let mut computer = Computer::new();
    let id = computer.save_host("web", USER, closed_port().await, None);
    let key = computer.key("id_web", None);
    let result = computer.check(&id, &key).await;
    assert!(
        matches!(result, Err(ConnectError::Unreachable(_))),
        "{result:?}"
    );
}

#[tokio::test]
async fn the_check_goes_through_the_jump_hosts_own_connection() {
    let jump_home = tempfile::tempdir().unwrap();
    let (jump, jump_port) = Server::start(jump_home.path(), Keys::Accept, SH).await;
    let mut computer = Computer::new();
    let key = computer.key("id_web", None);
    let home = home_with(key.public_key.as_deref().unwrap().as_bytes());
    let (target, port) = Server::start(home.path(), Keys::Accept, SH).await;
    let jump_id = computer.save_host("bastion", USER, jump_port, None);
    let id = computer.save_host("web", USER, port, Some(&jump_id));

    let shared = computer.connect(&id).await;
    assert_eq!(
        computer.answers.take_asked(),
        ["password me", "password me"]
    );
    jump.take_tried();
    target.take_tried();
    let answer = computer.check(&id, &key).await.unwrap();
    assert_eq!(answer, KeySignIn::Accepted);
    assert_eq!(target.take_tried(), ["publickey"]);
    assert!(jump.take_tried().is_empty());
    assert!(computer.answers.take_asked().is_empty());
    // The check closes its own Connection, not the Jump host's.
    target.wait_for_open(1).await;
    assert_eq!(jump.open.load(Ordering::SeqCst), 1);
    assert!(
        computer
            .install(&shared, &id, key.public_key.as_deref().unwrap())
            .await
            .is_ok_and(|found| found == KeyInstall::AlreadyPresent)
            || !has_sh()
    );

    // An error on the way names the Jump host and says nothing about the key.
    let away = computer.save_host("away", USER, closed_port().await, None);
    let behind = computer.save_host("behind", USER, port, Some(&away));
    let result = computer.check(&behind, &key).await;
    let Err(ConnectError::JumpHost { name, .. }) = result else {
        panic!("{result:?}");
    };
    assert_eq!(name, "away");
}

/// fish reads quotes its own way, so its user covers the whole command line.
#[tokio::test]
async fn a_real_server_takes_the_key_from_a_fish_user() {
    let Some(sshd) = support::sshd(Service::Ssh) else {
        return;
    };
    let mut computer = Computer::new();
    let mut key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    // Quotes and backslashes in a comment must not end the quoted argument.
    key.set_comment("me\\'; touch ~/injected; '\\");
    let ssh_dir = computer.dir.path().join(".ssh");
    fs::create_dir(&ssh_dir).unwrap();
    fs::write(
        ssh_dir.join("id_web"),
        key.to_openssh(LineEnding::LF).unwrap(),
    )
    .unwrap();
    let key = KeyFolder::new(ssh_dir).find("id_web").unwrap();
    let id = computer.save_host("web", support::FISH_USER, sshd.port, None);
    let (_, mut host) = computer.route(&id);
    host.address = sshd.host.clone();

    let password = Arc::new(TypedPassword(support::PASSWORD));
    let shared = computer
        .manager
        .connect(&host, password.clone())
        .await
        .unwrap();
    let public_key = key.public_key.as_deref().unwrap();
    let added = computer
        .manager
        .install_public_key(&shared, &[], &host, public_key)
        .await;
    let again = computer
        .manager
        .install_public_key(&shared, &[], &host, public_key)
        .await;
    let answer = computer
        .manager
        .check_key(&[], &host, (&key.path).into(), password)
        .await;
    let left = sshd.run_as_root(
        "cd /home/fester && stat -c '%a %U' .ssh .ssh/authorized_keys && ls; rm -rf .ssh injected",
    );
    assert_eq!(added.unwrap(), KeyInstall::Added);
    assert_eq!(again.unwrap(), KeyInstall::AlreadyPresent);
    assert_eq!(answer.unwrap(), KeySignIn::Accepted);
    assert!(left.starts_with("700 fester\n600 fester\n"), "{left}");
    assert!(!left.contains("injected"), "{left}");
}

/// Types one password and trusts the server.
struct TypedPassword(&'static str);

impl Prompter for TypedPassword {
    fn confirm_host_key(&self, _: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision> {
        Box::pin(async { HostKeyDecision::SaveAndTrust })
    }

    fn password(&self, _: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { Some(Secret::new(self.0)) })
    }
}

#[test]
fn using_a_key_file_is_saved_and_changes_nothing_else() {
    let mut computer = Computer::new();
    let id = computer.save_host("web", USER, 22, None);
    let before = computer.hosts.get(&id).unwrap().clone();
    let route = computer.hosts.jump_chain(&id).unwrap();
    computer
        .hosts
        .use_key_file(&id, "~/.ssh/id_web".into(), &route)
        .unwrap();
    let reopened = HostStore::open(computer.dir.path().join("hosts.json")).unwrap();
    let expected = Host {
        auth: HostAuth::Key {
            identity_file: "~/.ssh/id_web".into(),
        },
        identities_only: true,
        ..before
    };
    assert_eq!(reopened.get(&id), Some(&expected));

    let unknown = HostId::from("unknown".to_owned());
    assert!(computer
        .hosts
        .use_key_file(&unknown, "~/.ssh/id_web".into(), &route)
        .is_err());
}

#[test]
fn a_host_that_was_changed_during_the_check_does_not_get_the_key() {
    let mut computer = Computer::new();
    let jump = computer.save_host("bastion", USER, 22, None);
    let id = computer.save_host("web", USER, 22, Some(&jump));
    let before = computer.hosts.get(&id).unwrap().clone();
    let checked = computer.hosts.jump_chain(&id).unwrap();
    let edits: [fn(&mut [Host]); 7] = [
        |route| route[1].user = "deploy".into(),
        |route| route[1].address = "10.0.0.2".into(),
        |route| route[1].port = 2222,
        |route| route[1].auth = HostAuth::Auto,
        |route| route[0].user = "deploy".into(),
        |route| route[0].proxy = HostProxy::ProxyCommand("ssh -W %h:%p staging".into()),
        |route| route[1].proxy = HostProxy::Direct,
    ];
    let routes = edits.map(|edit| {
        let mut route = checked.clone();
        edit(&mut route);
        route
    });
    let without_jump = checked[1..].to_vec();
    for route in routes.iter().chain([&without_jump]) {
        let result = computer
            .hosts
            .use_key_file(&id, "~/.ssh/id_web".into(), route);
        assert!(
            matches!(result, Err(HostStoreError::ChangedMeanwhile)),
            "{result:?}"
        );
    }
    assert_eq!(computer.hosts.get(&id), Some(&before));
}
