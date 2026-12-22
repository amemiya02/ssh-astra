//! SSH Connections. [`ConnectionManager::connect`] returns one shared
//! [`Connection`] per Host; every remote Terminal, running Port forward and
//! File panel on that Host runs over it.
//!
//! Decisions that need the user (trusting a new host key, typing a password
//! or key passphrase, answering keyboard-interactive questions) are delegated
//! to a [`Prompter`], which the app implements with UI dialogs. A changed host
//! key is never put to the user: the connection is refused.
//!
//! Authentication tries, as far as the server allows: ssh-agent, the default
//! or specified private keys, password, keyboard-interactive (see `auth`). A
//! password or key passphrase saved in the CredentialVault is tried before asking.
//!
//! A Host behind Jump hosts is reached with
//! [`ConnectionManager::connect_through`]: each hop is its own Connection
//! (verified and authenticated like any other), and the next hop's SSH
//! transport runs inside a `direct-tcpip` channel of the previous one.
//!
//! Connections send keepalives (every 30 s by default, see
//! [`ConnectionManager::set_keepalive_interval`]) so a silently dead network
//! is noticed. A [`RemoteTerminal`] outlives its Connection dropping: it
//! reconnects and starts a new shell.

mod agent_forward;
mod algorithms;
mod auth;
pub mod durable;
mod elevated;
mod exec;
mod handshake;
mod health;
mod held;
mod host_keys;
pub mod host_run;
pub mod key_setup;
mod link;
mod os_detection;
mod outbound_proxy;
mod port_knock;
mod progress;
mod prompt_kind;
mod proxy_command;
pub(crate) mod remote_listen;
mod remote_terminal;
mod shell;
mod x11;

pub use algorithms::AlgorithmKind;
pub(crate) use auth::public_key_in;
pub use auth::Agent;
pub use elevated::Visudo;
pub(crate) use exec::ExecChannel;
pub(crate) use exec::ExecStream;
pub use exec::{shell_quote, ExecError, ExecLimits, ExecOutput};
pub use health::{ConnectionHealth, SLOW_REPLY, UNRESPONSIVE_AFTER};
pub use held::{HeldConnections, HeldEvent};
pub use host_keys::HostKeyRecord;
pub use outbound_proxy::ProxyError;
pub use progress::{AuthMethod, ConnectProgress, ConnectStage, ProgressStatus, ReachFrom};
pub use prompt_kind::{classify_prompt, looks_like_secret_prompt, PromptKind};
pub use remote_terminal::{DurableStatus, ReconnectPolicy, RemoteTerminal, RemoteTerminalOptions};
pub use shell::{RemoteShell, ShellSetup, DEFAULT_TERM};
pub use x11::{LocalX11, X11Problem};

use crate::util::MutexExt;
use agent_forward::AgentForwarding;
use host_keys::{Endpoint, HostKeys};
use progress::HopProgress;
pub(crate) use remote_listen::RemoteListener;
use remote_listen::Routes;
use x11::X11Forwarding;

use std::collections::HashMap;
use std::future::Future;
use std::net::{Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::PublicKeyOrCertificate;
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::net::TcpStream;
use tokio::sync::watch;

use crate::credentials::{CredentialVault, NoVault};
use crate::files::{FsError, HostFiles, LimitedFs, RemoteFs, SftpFs};
use crate::hosts::{Host, HostAuth, HostDraft, HostId, HostStoreError};
use crate::known_hosts::{KnownHosts, KnownHostsError};
use crate::proxy::{HostProxy, ProxyConfig};
use crate::terminal::{TerminalEvent, TerminalSize};
use shell::ShellEvent;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// How long the SSH handshake and authentication may wait on the server, not
/// counting time the user spends answering prompts.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
/// Unanswered keepalive intervals in a row that make a Connection suspected
/// lost; it is dropped after a further grace period (`ssh::health`).
const KEEPALIVE_MAX: usize = 3;

/// The silence that makes a Connection with keepalives every `interval`
/// suspected lost.
fn loss_limit(interval: Duration) -> Duration {
    interval * KEEPALIVE_MAX as u32
}
const DEFAULT_KEEPALIVE_SECONDS: u32 = 30;

/// The `connection` section of the settings file, as the core reads it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ConnectionSettings {
    /// Seconds between keepalives on an idle Connection; 0 sends none. Three
    /// silent intervals and a grace period drop the Connection (`ssh::health`).
    pub keepalive_seconds: u32,
    /// Unix socket or Windows named pipe; blank uses the system agent.
    pub agent_path: String,
    /// Detect the operating system once after a saved Host connects.
    pub detect_os: bool,
    /// Outbound proxy for Hosts that inherit the global choice.
    #[serde(deserialize_with = "crate::proxy::deserialize_global_proxy")]
    pub proxy: Option<ProxyConfig>,
}

impl Default for ConnectionSettings {
    fn default() -> Self {
        Self {
            keepalive_seconds: DEFAULT_KEEPALIVE_SECONDS,
            agent_path: String::new(),
            detect_os: true,
            proxy: None,
        }
    }
}

impl ConnectionSettings {
    /// The settings file section this is read from.
    pub const SECTION: &'static str = "connection";

    pub fn keepalive_interval(&self) -> Option<Duration> {
        (self.keepalive_seconds > 0).then(|| Duration::from_secs(self.keepalive_seconds.into()))
    }
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Whether an authenticated Connection is still usable, without holding it open.
pub type ConnectionAvailability = Box<dyn Fn() -> bool + Send + Sync>;
type ConnectionListener = dyn Fn(&HostId, ConnectionAvailability) + Send + Sync;

/// A server key not yet in known_hosts, put to the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostKeyPrompt {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    /// `SHA256:…`
    pub fingerprint: String,
}

/// How to handle a previously unknown host key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostKeyDecision {
    SaveAndTrust,
    TrustForRun,
    Reject,
}

/// A request for the password of `user@host`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasswordPrompt {
    pub host: String,
    pub user: String,
    /// The previous password was rejected.
    pub retry: bool,
    /// The CredentialVault can keep the answer: offer "save".
    pub can_save: bool,
}

/// A request for the passphrase of an encrypted private key file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PassphrasePrompt {
    pub key_path: PathBuf,
    /// The previous passphrase was wrong.
    pub retry: bool,
    /// The CredentialVault can keep the answer: offer "save".
    pub can_save: bool,
}

/// A request for the password `sudo` wants before Elevated file access
/// starts (ADR 0005). The answer is never saved, whatever `Secret::save` says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SudoPasswordPrompt {
    pub host: String,
    /// The login user `sudo` runs for.
    pub user: String,
    /// The account whose password `sudo` asks for: the user, or root under
    /// `targetpw` / `rootpw`.
    pub asked_for: String,
    /// The previous password was wrong.
    pub retry: bool,
}

/// A typed password or passphrase, and whether the user asked to save it in
/// the CredentialVault. It is saved only once it proves right.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret {
    pub value: String,
    pub save: bool,
}

impl Secret {
    /// Use once, do not save.
    pub fn new(value: impl Into<String>) -> Self {
        Self {
            value: value.into(),
            save: false,
        }
    }

    /// Use, and save it if it works.
    pub fn saved(value: impl Into<String>) -> Self {
        Self {
            value: value.into(),
            save: true,
        }
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Secret")
            .field("value", &"<redacted>")
            .field("save", &self.save)
            .finish()
    }
}

/// One round of keyboard-interactive authentication (e.g. an OTP code): the
/// server's questions, to be answered in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyboardInteractivePrompt {
    pub host: String,
    pub user: String,
    /// May be empty.
    pub name: String,
    /// May be empty.
    pub instructions: String,
    /// Never empty: rounds without questions are answered without asking.
    pub prompts: Vec<KeyboardInteractiveQuestion>,
    /// How much of the handshake time limit is left. The clock stands still
    /// while the question is open, so this holds until it is answered.
    /// Filled in by the handshake; `None` outside one.
    pub time_left: Option<std::time::Duration>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyboardInteractiveQuestion {
    pub text: String,
    /// Whether the answer may be shown while typed (false for secrets).
    pub echo: bool,
    /// What it asks for (`classify_prompt`): only a `Password` question is
    /// ever answered with the saved password.
    pub kind: PromptKind,
}

/// Asks the user to decide and reports progress during a connect.
/// Every `None` answer means the user cancelled, which cancels the connect.
pub trait Prompter: Send + Sync {
    /// Reports progress without waiting for a reply.
    fn progress(&self, _progress: ConnectProgress) {}

    /// How to trust this new host key, if at all.
    fn confirm_host_key(&self, prompt: HostKeyPrompt) -> BoxFuture<'_, HostKeyDecision>;
    /// The password.
    fn password(&self, prompt: PasswordPrompt) -> BoxFuture<'_, Option<Secret>>;
    /// The password for a first-hop outbound proxy.
    fn proxy_password(&self, _prompt: PasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        Box::pin(async { None })
    }
    /// The passphrase of an encrypted private key.
    fn passphrase(&self, prompt: PassphrasePrompt) -> BoxFuture<'_, Option<Secret>> {
        let _ = prompt;
        Box::pin(async { None })
    }
    /// Answers to the server's keyboard-interactive questions, one per
    /// question.
    fn keyboard_interactive(
        &self,
        prompt: KeyboardInteractivePrompt,
    ) -> BoxFuture<'_, Option<Vec<String>>> {
        let _ = prompt;
        Box::pin(async { None })
    }
    /// The password `sudo` asks for to start Elevated file access.
    fn sudo_password(&self, prompt: SudoPasswordPrompt) -> BoxFuture<'_, Option<Secret>> {
        let _ = prompt;
        Box::pin(async { None })
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConnectError {
    #[error("cannot reach the host: {0}")]
    Unreachable(String),
    #[error(transparent)]
    Proxy(#[from] ProxyError),
    #[error("the ProxyCommand is empty or invalid")]
    ProxyCommandInvalid,
    #[error("the Host address, port, or username is invalid for ProxyCommand substitution")]
    ProxyCommandTarget,
    #[error("cannot start the ProxyCommand: {0}")]
    ProxyCommandStart(#[source] std::io::Error),
    #[error("the ProxyCommand closed the SSH transport{separator}{stderr}", separator = if .stderr.is_empty() { "" } else { "\n" })]
    ProxyCommandFailed { stderr: String },
    #[error("the host did not answer in time")]
    TimedOut,
    /// The server's key differs from the one recorded: possibly an attack.
    #[error("the host key for {host}:{port} has changed (now {fingerprint}, recorded {known})")]
    HostKeyMismatch {
        host: String,
        port: u16,
        fingerprint: String,
        known: HostKeyRecord,
    },
    #[error("the host key {fingerprint} is marked as revoked")]
    HostKeyRevoked { fingerprint: String },
    #[error("the host key was not trusted")]
    HostKeyDeclined,
    #[error("host certificates are not supported yet")]
    HostCertificateUnsupported,
    #[error(transparent)]
    KnownHosts(#[from] KnownHostsError),
    /// Password or keyboard-interactive answers were rejected.
    #[error("authentication failed")]
    AuthenticationFailed,
    #[error("cannot use the private key {}: {reason}", path.display())]
    KeyUnreadable { path: PathBuf, reason: String },
    #[error("wrong passphrase for the private key {}", path.display())]
    KeyPassphraseIncorrect { path: PathBuf },
    #[error("the server rejected the private key {}", path.display())]
    KeyRejected { path: PathBuf },
    #[error("the server rejected every key in ssh-agent")]
    AgentKeysRejected,
    /// The server allows no method this Host can use (e.g. it wants a key
    /// and none is configured or in the agent).
    #[error("no usable authentication method (the server accepts: {})", methods.join(", "))]
    NoSupportedMethod { methods: Vec<String> },
    #[error("the approved SSH destination does not match the Connection target")]
    SshLinkTargetChanged,
    #[error("cancelled")]
    Cancelled,
    /// The server shares no `kind` algorithm with Host `host` (which may
    /// be a Jump host on the way). `legacy_fix`: allowing legacy
    /// algorithms on that Host would give one.
    #[error("the server offers no {kind} algorithm this Host uses (it offers: {})", offered.join(", "))]
    NoCommonAlgorithm {
        host: HostId,
        kind: AlgorithmKind,
        offered: Vec<String>,
        legacy_fix: bool,
    },
    /// The server ended the Connection during authentication after the
    /// app offered `agent_keys` (more than two) keys from ssh-agent: it
    /// counts each as a try (OpenSSH's `MaxAuthTries`). Choosing one key
    /// for Host `host` avoids it.
    #[error("the server disconnected after too many authentication tries: ssh-agent offered {agent_keys} keys")]
    TooManyAgentKeys { host: HostId, agent_keys: usize },
    #[error("SSH error: {0}")]
    Protocol(String),
    /// A knock of the Host's port knocking sequence could not be sent (its
    /// address did not resolve, or the network refused the packet).
    #[error("port knocking failed: {reason}")]
    PortKnockFailed { reason: String },
    /// The knocks went out, but the SSH port stayed closed: the server said
    /// nothing before the connection ended or timed out.
    #[error("the SSH port stayed closed after port knocking ({reason})")]
    PortKnockClosed { reason: String },
    /// A hop before the target failed: `name` is that Jump host's name.
    #[error("jump host {name}: {source}")]
    JumpHost {
        name: String,
        #[source]
        source: Box<ConnectError>,
    },
}

impl From<russh::Error> for ConnectError {
    fn from(e: russh::Error) -> Self {
        ConnectError::Protocol(e.to_string())
    }
}

impl ConnectError {
    /// Stable errors for logs. Protocol errors can contain peer-supplied text.
    fn log_kind(&self) -> &'static str {
        match self {
            Self::Unreachable(_) => "unreachable",
            Self::Proxy(error) => error.kind(),
            Self::ProxyCommandInvalid => "proxyCommandInvalid",
            Self::ProxyCommandTarget => "proxyCommandTarget",
            Self::ProxyCommandStart(_) => "proxyCommandStart",
            Self::ProxyCommandFailed { .. } => "proxyCommandFailed",
            Self::TimedOut => "timedOut",
            Self::HostKeyMismatch { .. } => "hostKeyMismatch",
            Self::HostKeyRevoked { .. } => "hostKeyRevoked",
            Self::HostKeyDeclined => "hostKeyDeclined",
            Self::HostCertificateUnsupported => "hostCertificateUnsupported",
            Self::KnownHosts(_) => "knownHosts",
            Self::AuthenticationFailed => "authenticationFailed",
            Self::KeyUnreadable { .. } => "keyUnreadable",
            Self::KeyPassphraseIncorrect { .. } => "keyPassphraseIncorrect",
            Self::KeyRejected { .. } => "keyRejected",
            Self::AgentKeysRejected => "agentKeysRejected",
            Self::NoSupportedMethod { .. } => "noSupportedMethod",
            Self::SshLinkTargetChanged => "sshLinkTargetChanged",
            Self::Cancelled => "cancelled",
            Self::NoCommonAlgorithm { .. } => "noCommonAlgorithm",
            Self::TooManyAgentKeys { .. } => "tooManyAgentKeys",
            Self::Protocol(_) => "protocol",
            Self::PortKnockFailed { .. } => "portKnockFailed",
            Self::PortKnockClosed { .. } => "portKnockClosed",
            Self::JumpHost { source, .. } => source.log_kind(),
        }
    }
}

fn log_hop<T>(id: &HostId, step: &str, result: &Result<T, ConnectError>) {
    match result {
        Ok(_) => log::info!("connection hop={id} step={step} result=success"),
        Err(error) => log::warn!(
            "connection hop={id} step={step} result={}",
            error.log_kind()
        ),
    }
}

/// Hands out one shared [`Connection`] per Host. A Connection lives while
/// anything (a Terminal, …) holds it, and disconnects when the last holder
/// drops it. Concurrent connects to the same Host coalesce: the first one
/// connects, the others wait for it and share its Connection.
/// Saved Hosts' temporary key trust lasts for the lifetime of the manager.
pub struct ConnectionManager {
    host_keys: Arc<HostKeys>,
    promoted_host_keys: Mutex<HashMap<HostId, Arc<HostKeys>>>,
    agent: Mutex<Agent>,
    local_x11: LocalX11,
    home_dir: Option<PathBuf>,
    vault: Arc<dyn CredentialVault>,
    /// Read when a Connection opens; changing it leaves open ones as they are.
    keepalive_interval: Mutex<Option<Duration>>,
    proxy: Mutex<Option<ProxyConfig>>,
    handshake_timeout: Duration,
    slots: Mutex<HashMap<HostId, Arc<Slot>>>,
    connection_listener: Option<Box<ConnectionListener>>,
    /// Each Host's shared SFTP session ([`Self::live_sftp`]), kept only while
    /// something holds it and tied to the Connection it was opened on.
    sftp: tokio::sync::Mutex<HashMap<HostId, SharedSftp>>,
}

/// A Host's shared SFTP session and the Connection it runs on.
type SharedSftp = (Weak<Connection>, Weak<SftpFs>);

/// A Host's Connection, if any. The connect gate coalesces concurrent opens;
/// the current transport can be read without waiting for authentication.
#[derive(Default)]
struct Slot {
    connecting: tokio::sync::Mutex<()>,
    current: Mutex<Weak<Connection>>,
}

impl Slot {
    fn live(&self) -> Option<Arc<Connection>> {
        self.current
            .lock_or_recover()
            .upgrade()
            .filter(|connection| !connection.is_closed())
    }

    fn publish(&self, connection: &Arc<Connection>) {
        *self.current.lock_or_recover() = Arc::downgrade(connection);
    }
}

/// An SSH destination supplied by Quick connect. An omitted user means the local user.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickConnectTarget {
    pub address: String,
    pub port: u16,
    pub user: Option<String>,
}

impl QuickConnectTarget {
    fn matches(&self, address: &str, port: u16, user: &str) -> bool {
        self.address == address && self.port == port && self.user.as_deref() == Some(user)
    }

    pub fn matches_host(&self, host: &Host) -> bool {
        self.matches(&host.address, host.port, &host.user)
    }
}

/// Ephemeral connection settings and key trust, held while their tabs are open.
pub struct TemporaryHost {
    host: Host,
    keys: Arc<HostKeys>,
}

impl TemporaryHost {
    pub fn host(&self) -> &Host {
        &self.host
    }
}

#[derive(Clone, Copy)]
enum ConnectionPurpose<'a> {
    Shared,
    Temporary(&'a Arc<HostKeys>),
    Test,
    /// Tries the target's selected key and nothing else, over the shared
    /// Connections of its Jump hosts (`auth::AuthSources::key_check`).
    KeyCheck(&'a AtomicBool),
}

impl ConnectionManager {
    /// A manager that does not use any ssh-agent; see [`Self::with_agent`].
    pub fn new(known_hosts: KnownHosts) -> Self {
        Self {
            host_keys: Arc::new(HostKeys::new(known_hosts)),
            promoted_host_keys: Mutex::default(),
            agent: Mutex::new(Agent::None),
            local_x11: LocalX11::default(),
            home_dir: std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from),
            vault: Arc::new(NoVault),
            keepalive_interval: Mutex::new(ConnectionSettings::default().keepalive_interval()),
            proxy: Mutex::default(),
            handshake_timeout: HANDSHAKE_TIMEOUT,
            slots: Mutex::default(),
            connection_listener: None,
            sftp: tokio::sync::Mutex::default(),
        }
    }

    /// Reports each newly authenticated shared Connection after publishing it
    /// in the Host's slot. Reusing a live Connection leaves it unchanged.
    pub fn with_connection_listener(
        mut self,
        listener: impl Fn(&HostId, ConnectionAvailability) + Send + Sync + 'static,
    ) -> Self {
        self.connection_listener = Some(Box::new(listener));
        self
    }

    /// Offers the keys of `agent` before any other method. The app passes
    /// [`Agent::System`].
    pub fn with_agent(mut self, agent: Agent) -> Self {
        self.agent = Mutex::new(agent);
        self
    }

    /// Where Hosts with X11 forwarding on show their programs' windows. The
    /// app passes [`LocalX11::system`]; without this there is nowhere.
    pub fn with_local_x11(mut self, local_x11: LocalX11) -> Self {
        self.local_x11 = local_x11;
        self
    }

    /// Resolves default key paths and `~/` in private key paths against `home_dir`.
    pub fn with_home_dir(mut self, home_dir: impl Into<PathBuf>) -> Self {
        self.home_dir = Some(home_dir.into());
        self
    }

    /// The directory `~/` in private key paths stands for.
    pub fn home_dir(&self) -> Option<&Path> {
        self.home_dir.as_deref()
    }

    /// Uses the passwords and key passphrases saved in `vault`, and saves
    /// there what the user asks to. The app passes `credentials::system_vault()`;
    /// without this nothing is saved.
    pub fn with_vault(mut self, vault: Arc<dyn CredentialVault>) -> Self {
        self.vault = vault;
        self
    }

    /// How long the SSH handshake and authentication of each hop may wait on
    /// the server (20 s by default); time spent in prompts does not count.
    /// Running out fails the connect with [`ConnectError::TimedOut`].
    pub fn with_handshake_timeout(mut self, timeout: Duration) -> Self {
        self.handshake_timeout = timeout;
        self
    }

    /// The default interval for new Connections whose Hosts inherit it
    /// (`None`: never). Three silent intervals and a grace period drop the
    /// Connection (`ssh::health`).
    pub fn set_keepalive_interval(&self, interval: Option<Duration>) {
        *self.keepalive_interval.lock_or_recover() = interval;
    }

    /// Sets the global connection settings for new Connections.
    pub fn apply_settings(&self, settings: &ConnectionSettings) {
        self.set_keepalive_interval(settings.keepalive_interval());
        *self.agent.lock_or_recover() =
            Agent::from_path(&settings.agent_path, self.home_dir.as_deref());
        *self.proxy.lock_or_recover() = settings.proxy.clone();
    }

    fn client_config(&self, host: &Host) -> Arc<client::Config> {
        let keepalive_interval = match host.keepalive_seconds {
            Some(0) => None,
            Some(seconds) => Some(Duration::from_secs(u64::from(seconds))),
            None => *self.keepalive_interval.lock_or_recover(),
        };
        let preferred = algorithms::preferred(host.allow_legacy_algorithms);
        Arc::new(client::Config {
            preferred,
            keepalive_interval,
            // The health monitor drops a silent Connection itself, after
            // its grace period (`ssh::health`), so russh keeps sending
            // keepalives through it.
            keepalive_max: 0,
            // A backstop behind that (it also bounds a write the server
            // stopped reading): nothing at all received for this long drops
            // the Connection. Off with keepalives off, so an idle Connection
            // stays.
            inactivity_timeout: keepalive_interval
                .map(|k| k * (KEEPALIVE_MAX as u32 + 2) + health::RECOVERY_GRACE),
            nodelay: true,
            ..Default::default()
        })
    }

    /// The live Connection to `host`, or a new one: verifies the host key
    /// against known_hosts and authenticates, asking `prompter` as needed.
    /// While another connect to `host` is in flight this waits for it and
    /// shares its Connection; if that one fails, this one tries itself.
    pub async fn connect(
        &self,
        host: &Host,
        prompter: Arc<dyn Prompter>,
    ) -> Result<Arc<Connection>, ConnectError> {
        self.connect_through(&[], host, prompter).await
    }

    /// Like [`connect`](Self::connect), for a Host reached through
    /// `jump_hosts` (outermost first, as `HostStore::jump_chain` lists them
    /// before the Host itself). Every hop is a shared Connection of its own,
    /// checked against known_hosts and authenticated in turn; a failing hop
    /// is reported as [`ConnectError::JumpHost`] with its name.
    pub async fn connect_through(
        &self,
        jump_hosts: &[Host],
        host: &Host,
        prompter: Arc<dyn Prompter>,
    ) -> Result<Arc<Connection>, ConnectError> {
        self.connect_route(jump_hosts, host, prompter, ConnectionPurpose::Shared)
            .await
    }

    /// Allocates a fresh identity without touching the Host store or credential vault.
    pub fn temporary_host(
        &self,
        target: QuickConnectTarget,
        local_user: &str,
    ) -> Result<TemporaryHost, HostStoreError> {
        let QuickConnectTarget {
            address,
            port,
            user,
        } = target;
        let user = user.unwrap_or_else(|| local_user.to_owned());
        let endpoint = if address.contains(':') {
            address
                .parse::<Ipv6Addr>()
                .map_err(|_| HostStoreError::Invalid("address"))?;
            format!("[{address}]")
        } else if address
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        {
            address.clone()
        } else {
            return Err(HostStoreError::Invalid("address"));
        };
        let name = if port == 22 {
            format!("{user}@{endpoint}")
        } else {
            format!("{user}@{endpoint}:{port}")
        };
        let host = HostDraft {
            name,
            tags: Vec::new(),
            icon: None,
            color: None,
            address,
            port,
            user,
            auth: HostAuth::Auto,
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
            jump_host: None,
            terminal_scheme: None,
            default_directory: None,
            durable_terminal: false,
            in_terminal_downloads: Default::default(),
            notes: String::new(),
            elevated_files: false,
            port_knock: None,
            terminal: Default::default(),
        }
        .into_host(HostId::generate())?;
        Ok(TemporaryHost {
            host,
            keys: Arc::new(self.host_keys.scoped()),
        })
    }

    /// Shares the Temporary Host's live Connection, with key trust scoped to
    /// this Host and no credential lookup or saving.
    pub async fn connect_temporary(
        &self,
        temporary: &TemporaryHost,
        prompter: Arc<dyn Prompter>,
    ) -> Result<Arc<Connection>, ConnectError> {
        self.connect_route(
            &[],
            temporary.host(),
            prompter,
            ConnectionPurpose::Temporary(&temporary.keys),
        )
        .await
    }

    /// Keeps the key scope when a Temporary Host is saved under the same id.
    /// An in-flight handshake can still record trust in this scope.
    pub fn preserve_temporary_host_trust(&self, temporary: &TemporaryHost) {
        self.promoted_host_keys
            .lock_or_recover()
            .insert(temporary.host.id.clone(), Arc::clone(&temporary.keys));
    }

    /// Authenticates on a private Connection at every hop, then closes the
    /// route. It opens no shell, tries no SSH credentials from the vault,
    /// and never saves credentials. It can use a configured proxy password.
    pub async fn test_connection(
        &self,
        jump_hosts: &[Host],
        host: &Host,
        prompter: Arc<dyn Prompter>,
    ) -> Result<(), ConnectError> {
        let connection = self
            .connect_route(jump_hosts, host, prompter, ConnectionPurpose::Test)
            .await?;
        // Disconnect from the target back out through its Jump hosts. The
        // timeout bounds shutdown if a transport stops responding after login.
        let _ = tokio::time::timeout(CONNECT_TIMEOUT, disconnect_route(connection)).await;
        Ok(())
    }

    async fn connect_route(
        &self,
        jump_hosts: &[Host],
        host: &Host,
        prompter: Arc<dyn Prompter>,
        purpose: ConnectionPurpose<'_>,
    ) -> Result<Arc<Connection>, ConnectError> {
        let mut via = None;
        let jump_purpose = match purpose {
            ConnectionPurpose::KeyCheck(_) => ConnectionPurpose::Shared,
            other => other,
        };
        for jump in jump_hosts {
            let hop = self
                .hop(jump, via, prompter.clone(), true, jump_purpose)
                .await;
            let hop = hop.map_err(|e| ConnectError::JumpHost {
                name: jump.name.clone(),
                source: Box::new(e),
            })?;
            via = Some((hop, jump.name.clone()));
        }
        self.hop(host, via, prompter, false, purpose).await
    }

    /// The live Connection to `host`, or a new one opened directly or, with
    /// `via`, through that Jump host's Connection (and its name).
    async fn hop(
        &self,
        host: &Host,
        via: Option<(Arc<Connection>, String)>,
        prompter: Arc<dyn Prompter>,
        jump_host: bool,
        purpose: ConnectionPurpose<'_>,
    ) -> Result<Arc<Connection>, ConnectError> {
        let progress = HopProgress {
            host,
            jump_host,
            prompter: prompter.as_ref(),
        };
        if !matches!(purpose, ConnectionPurpose::Temporary(_)) {
            log::info!(
                "connection identity {}",
                serde_json::json!({
                    "id": host.id, "name": host.name, "address": host.address, "user": host.user,
                    "port": host.port,
                })
            );
        }
        let open = || async {
            match via {
                None => {
                    log::info!("connection hop={} step=tcp result=starting", host.id);
                    // Read once: the global proxy may change before the
                    // Connection is up.
                    let proxy = self.first_hop_proxy(host);
                    let stream = self
                        .open_first_hop(progress, host, &proxy, prompter.as_ref(), purpose)
                        .await;
                    log_hop(&host.id, "tcp", &stream);
                    let opened = match stream? {
                        FirstHop::Socket(stream) => {
                            self.establish(progress, stream, prompter.clone(), None, purpose)
                                .await
                        }
                        FirstHop::Knocked(stream, heard) => self
                            .establish(progress, stream, prompter.clone(), None, purpose)
                            .await
                            .map_err(|error| port_knock::closed_after_knocking(error, &heard)),
                        FirstHop::Command(stream, process) => {
                            match self
                                .establish(progress, stream, prompter.clone(), None, purpose)
                                .await
                            {
                                Ok(mut connection) => {
                                    connection._proxy_command = Some(process);
                                    Ok(connection)
                                }
                                Err(error) => Err(process.connect_error(error).await),
                            }
                        }
                    };
                    opened.map(|mut connection| {
                        connection.proxy = Some(proxy);
                        connection
                    })
                }
                Some((jump, name)) => {
                    log::info!(
                        "connection hop={} step=jump-tunnel result=starting",
                        host.id
                    );
                    let reach =
                        progress.start_from(ConnectStage::Reach, ReachFrom::JumpHost { name });
                    let stream = jump.open_tunnel(host).await;
                    log_hop(&host.id, "jump-tunnel", &stream);
                    self.establish(
                        progress,
                        reach.finish(stream)?,
                        prompter.clone(),
                        Some(jump),
                        purpose,
                    )
                    .await
                }
            }
        };
        let result = match purpose {
            ConnectionPurpose::Shared | ConnectionPurpose::Temporary(_) => {
                self.shared(progress, open).await
            }
            ConnectionPurpose::Test | ConnectionPurpose::KeyCheck(_) => {
                open().await.map(Arc::new).inspect(Connection::watch_over)
            }
        };
        log_hop(&host.id, "connect", &result);
        result
    }

    /// How this computer dials `host` as a first hop: the Host's own choice,
    /// else the one for every Host.
    fn first_hop_proxy(&self, host: &Host) -> HostProxy {
        match &host.proxy {
            HostProxy::Inherit => {
                let proxy = self.proxy.lock_or_recover().clone();
                proxy.map_or(HostProxy::Direct, HostProxy::Override)
            }
            chosen => chosen.clone(),
        }
    }

    /// The hop on `connection`'s route whose open Connection does not lead
    /// where that Host does now, through the same Jump hosts and proxy. A
    /// shared Connection outlives an edit of its Host.
    fn outdated_hop<'h>(
        &self,
        connection: &Connection,
        jump_hosts: &'h [Host],
        host: &'h Host,
    ) -> Option<&'h Host> {
        let endpoint = &connection.endpoint;
        if endpoint.address != host.address
            || endpoint.port != host.port
            || connection.authenticated_user != host.user
        {
            return Some(host);
        }
        match (jump_hosts.split_last(), &connection.via) {
            (None, None) => (connection.proxy != Some(self.first_hop_proxy(host))).then_some(host),
            (Some((jump, before)), Some(via)) if via.endpoint.id == jump.id => {
                self.outdated_hop(via, before, jump)
            }
            _ => Some(host),
        }
    }

    /// Opens the first hop's stream, reporting each step: through the
    /// ProxyCommand or the `proxy` one `reach` step; directly `resolve`, then
    /// `knock` when the Host has a sequence, then `reach`.
    async fn open_first_hop(
        &self,
        progress: HopProgress<'_>,
        host: &Host,
        proxy: &HostProxy,
        prompter: &dyn Prompter,
        purpose: ConnectionPurpose<'_>,
    ) -> Result<FirstHop, ConnectError> {
        let proxy = match proxy {
            HostProxy::Inherit | HostProxy::Direct => None,
            HostProxy::Override(config) => Some(config.clone()),
            HostProxy::ProxyCommand(command) => {
                let reach = progress.start_from(ConnectStage::Reach, ReachFrom::ProxyCommand);
                let (stream, process) = reach.finish(proxy_command::start(command, host))?;
                return Ok(FirstHop::Command(stream, process));
            }
        };
        if let Some(config) = proxy {
            let reach = progress.start_from(ConnectStage::Reach, ReachFrom::Proxy);
            let can_save = matches!(purpose, ConnectionPurpose::Shared);
            // The global proxy's password belongs to no Host.
            let owner = (!host.proxy.is_inherit()).then_some(&host.id);
            let credentials = outbound_proxy::ProxyCredentials::new(&self.vault, owner, can_save);
            let dialed = outbound_proxy::dial(config, host, credentials, prompter).await;
            return reach.finish(dialed).map(FirstHop::Socket);
        }
        let resolve = progress.start_from(ConnectStage::Resolve, ReachFrom::Here);
        let addresses = resolve_address(host)
            .await
            .map_err(|error| match host.port_knock {
                // The knocks need the address first: a knocking Host that does
                // not resolve fails as port knocking.
                Some(_) => ConnectError::PortKnockFailed {
                    reason: "the Host address did not resolve".into(),
                },
                None => error,
            });
        let addresses = resolve.finish(addresses)?;
        match &host.port_knock {
            None => {
                let reach = progress.start_from(ConnectStage::Reach, ReachFrom::Here);
                reach
                    .finish(with_connect_timeout(TcpStream::connect(&addresses[..])).await)
                    .map(|stream| FirstHop::Socket(BufReader::new(stream)))
            }
            // Only a Host this computer dials itself is knocked on: a proxy
            // or a Jump host would have to send the knocks. A knock opens
            // the port to one source and destination, so the SSH connection
            // goes to the address knocked on.
            Some(sequence) => {
                let target = addresses[0].ip();
                let knock = progress.start_from(ConnectStage::Knock, ReachFrom::Here);
                knock.finish(port_knock::knock(target, sequence).await)?;
                let reach = progress.start_from(ConnectStage::Reach, ReachFrom::Here);
                let stream = open_tcp_to(SocketAddr::new(target, host.port))
                    .await
                    .map_err(|error| port_knock::closed_after_knocking(error, &Default::default()));
                let (stream, heard) =
                    port_knock::Listening::new(BufReader::new(reach.finish(stream)?));
                Ok(FirstHop::Knocked(stream, heard))
            }
        }
    }

    /// The Host's live Connection, if it has one, without connecting. While
    /// a connect to it is in flight, waits for that one.
    pub async fn live(&self, id: &HostId) -> Option<Arc<Connection>> {
        let slot = self.slot(id);
        let _connecting = slot.connecting.lock().await;
        slot.live()
    }

    /// The number of live, shared SSH transports, including those held only by SFTP or a Jump host.
    pub fn live_count(&self) -> usize {
        self.slots
            .lock_or_recover()
            .values()
            .filter(|slot| slot.live().is_some())
            .count()
    }

    /// A new SFTP session of its own on the Host's live Connection (a File
    /// panel's, so browsing never waits behind a transfer). Never connects:
    /// [`FsError::NotConnected`] if the Host has no Connection.
    pub async fn open_sftp(&self, id: &HostId) -> Result<SftpFs, FsError> {
        let connection = self.live(id).await.ok_or(FsError::NotConnected)?;
        connection.open_sftp().await
    }

    /// The Host's shared SFTP session on its live Connection, for transfers
    /// and remote edits: opened on first use and handed out again while
    /// anything holds it and its Connection is the live one, so a reconnect
    /// gets a new session. Never connects ([`FsError::NotConnected`]).
    pub async fn live_sftp(&self, id: &HostId) -> Result<Arc<SftpFs>, FsError> {
        let connection = self.live(id).await.ok_or(FsError::NotConnected)?;
        self.sftp_for_connection(id, &connection).await
    }

    /// [`Self::open_sftp`], or Limited file access where the server has no
    /// SFTP ([`Connection::open_files`]).
    pub async fn open_files(&self, id: &HostId) -> Result<HostFiles, FsError> {
        let connection = self.live(id).await.ok_or(FsError::NotConnected)?;
        connection.open_files().await
    }

    /// [`Self::live_sftp`], or Limited file access on the live Connection
    /// where the server has no SFTP: what transfers, remote edits and path
    /// lookups run on.
    pub async fn live_files(&self, id: &HostId) -> Result<Arc<dyn RemoteFs>, FsError> {
        let connection = self.live(id).await.ok_or(FsError::NotConnected)?;
        match self.sftp_for_connection(id, &connection).await {
            Ok(session) => Ok(session),
            Err(FsError::SftpUnavailable) => Ok(Arc::new(LimitedFs::new(connection))),
            Err(error) => Err(error),
        }
    }

    /// Reuses the Host's shared SFTP session for this exact transport.
    pub async fn sftp_for_connection(
        &self,
        id: &HostId,
        connection: &Arc<Connection>,
    ) -> Result<Arc<SftpFs>, FsError> {
        let mut sessions = self.sftp.lock().await;
        sessions.retain(|_, (on, session)| on.strong_count() > 0 && session.strong_count() > 0);
        if let Some((on, session)) = sessions.get(id) {
            if let (Some(on), Some(session)) = (on.upgrade(), session.upgrade()) {
                if Arc::ptr_eq(&on, connection) {
                    return Ok(session);
                }
            }
        }
        let session = Arc::new(connection.open_sftp().await?);
        sessions.insert(
            id.clone(),
            (Arc::downgrade(connection), Arc::downgrade(&session)),
        );
        Ok(session)
    }

    /// The live Connection in the Host's slot, or the one `establish` opens,
    /// which is then kept there for later connects.
    async fn shared<F, Fut>(
        &self,
        progress: HopProgress<'_>,
        establish: F,
    ) -> Result<Arc<Connection>, ConnectError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Connection, ConnectError>>,
    {
        let id = &progress.host.id;
        let slot = self.slot(id);
        let connecting = match slot.connecting.try_lock() {
            Ok(connecting) => connecting,
            Err(_) => {
                let waiting = progress.start(ConnectStage::Waiting);
                let connecting = slot.connecting.lock().await;
                waiting.end(ProgressStatus::Succeeded);
                connecting
            }
        };
        if let Some(live) = slot.live() {
            log::info!("connection hop={id} step=connect result=reused");
            progress.reused();
            return Ok(live);
        }
        let connection = Arc::new(establish().await?);
        connection.watch_over();
        slot.publish(&connection);
        drop(connecting);
        if let Some(listener) = &self.connection_listener {
            let weak = Arc::downgrade(&connection);
            listener(
                id,
                Box::new(move || {
                    weak.upgrade()
                        .is_some_and(|connection| !connection.is_closed())
                }),
            );
        }
        Ok(connection)
    }

    /// `id`'s slot, created on first use. Slots of Hosts with no Connection
    /// and no connect in flight are dropped on the way.
    fn slot(&self, id: &HostId) -> Arc<Slot> {
        let mut slots = self.slots.lock_or_recover();
        slots.retain(|_, slot| Arc::strong_count(slot) > 1 || slot.live().is_some());
        Arc::clone(slots.entry(id.clone()).or_default())
    }

    /// Runs SSH to `host` over `stream`: host key check, then authentication,
    /// within the handshake timeout (which stops while a prompt is open).
    async fn establish<S>(
        &self,
        progress: HopProgress<'_>,
        stream: S,
        prompter: Arc<dyn Prompter>,
        via: Option<Arc<Connection>>,
        purpose: ConnectionPurpose<'_>,
    ) -> Result<Connection, ConnectError>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let timeout = if via.is_none() && matches!(progress.host.proxy, HostProxy::ProxyCommand(_))
        {
            self.handshake_timeout.min(CONNECT_TIMEOUT)
        } else {
            self.handshake_timeout
        };
        let deadline = handshake::Deadline::new(timeout);
        let prompter: Arc<dyn Prompter> = Arc::new(handshake::Paused {
            inner: prompter,
            deadline: Arc::clone(&deadline),
        });
        let work = self.handshake(
            progress,
            stream,
            prompter,
            via,
            Arc::clone(&deadline),
            purpose,
        );
        handshake::within(&deadline, work)
            .await
            .unwrap_or(Err(ConnectError::TimedOut))
    }

    async fn handshake<S>(
        &self,
        progress: HopProgress<'_>,
        stream: S,
        prompter: Arc<dyn Prompter>,
        via: Option<Arc<Connection>>,
        deadline: Arc<handshake::Deadline>,
        purpose: ConnectionPurpose<'_>,
    ) -> Result<Connection, ConnectError>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let host = progress.host;
        let host_key = progress.start(ConnectStage::HostKey);
        let failure = Arc::new(Mutex::new(None));
        let routes = Routes::default();
        let config = self.client_config(host);
        let (keepalive_samples, keepalive_rtt) = config
            .keepalive_interval
            .map(|_| watch::channel(None))
            .unzip();
        let cut = Arc::new(link::LinkCut::default());
        let (health, health_stop) = health::HealthMonitor::start(
            config.keepalive_interval.map(loss_limit),
            Arc::clone(&cut),
        );
        let agent = self.agent.lock_or_recover().clone();
        let agent_forwarding = (matches!(purpose, ConnectionPurpose::Shared)
            && host.forward_agent
            && agent != Agent::None)
            .then(|| Arc::new(AgentForwarding::new(agent.clone())));
        let x11 = (matches!(purpose, ConnectionPurpose::Shared) && host.forward_x11)
            .then(|| Arc::new(X11Forwarding::new(self.local_x11.clone())));
        let endpoint = Arc::new(Endpoint {
            id: host.id.clone(),
            address: host.address.clone(),
            port: host.port,
            via: via.as_ref().map(|jump| Arc::clone(&jump.endpoint)),
        });
        let (parted, parting) = watch::channel(None);
        let handler = ClientHandler {
            parted,
            routes: routes.clone(),
            keepalive_samples,
            health: Arc::clone(&health),
            agent_forwarding: agent_forwarding.clone(),
            x11: x11.clone(),
            endpoint: Arc::clone(&endpoint),
            host_keys: match purpose {
                ConnectionPurpose::Temporary(keys) => Arc::clone(keys),
                _ => self
                    .promoted_host_keys
                    .lock_or_recover()
                    .get(&host.id)
                    .cloned()
                    .unwrap_or_else(|| Arc::clone(&self.host_keys)),
            },
            prompter: prompter.clone(),
            failure: failure.clone(),
        };
        log::info!("connection hop={} step=handshake result=starting", host.id);
        let stream = link::Severable::new(stream, Arc::clone(&cut));
        let handshake = client::connect_stream(config, stream, handler)
            .await
            .map_err(|error| {
                let recorded = failure.lock().ok().and_then(|mut f| f.take());
                recorded
                    .or_else(|| algorithms::no_common_algorithm(host, &error))
                    .unwrap_or_else(|| error.into())
            });
        log_hop(&host.id, "handshake", &handshake);
        let mut handle = host_key.finish(handshake)?;

        let mut login = progress.start(ConnectStage::Authenticate);
        let vault: Arc<dyn CredentialVault> = match purpose {
            ConnectionPurpose::Shared => Arc::clone(&self.vault),
            ConnectionPurpose::Temporary(_)
            | ConnectionPurpose::Test
            | ConnectionPurpose::KeyCheck(_) => Arc::new(NoVault),
        };
        let key_check = match purpose {
            ConnectionPurpose::KeyCheck(more_wanted) => Some(more_wanted),
            _ => None,
        };
        let authenticated = auth::authenticate(
            &mut handle,
            host,
            auth::AuthSources {
                agent: &agent,
                home_dir: self.home_dir.as_deref(),
                vault: &vault,
                key_check,
                parting: &parting,
            },
            prompter.as_ref(),
            deadline,
            &mut login,
        )
        .await;
        log_hop(&host.id, "authentication", &authenticated);
        login.finish(authenticated)?;
        // Different Jump routes and accounts may expose different files
        // at the same SFTP path, including when the server uses chroots.
        let file_namespace = format!(
            "{}{:?}@{:?}:{};",
            via.as_ref().map_or("", |jump| jump.file_namespace()),
            host.user,
            host.address,
            host.port,
        );
        Ok(Connection {
            handle,
            keepalive_rtt,
            health,
            _health_stop: health_stop,
            cut,
            parting,
            ended_by_user: AtomicBool::new(false),
            endpoint,
            routes,
            agent_forwarding,
            x11,
            authenticated_user: host.user.clone(),
            file_namespace,
            reconnect_failure_reported: Arc::default(),
            sftp_refused: AtomicBool::new(false),
            durable: Default::default(),
            archive_tools: Default::default(),
            _proxy_command: None,
            proxy: None,
            via,
        })
    }
}

async fn disconnect_route(mut connection: Arc<Connection>) {
    // Private connections have one owner: the next hop, or the test itself.
    // A shared Jump host stays up for its other holders.
    while let Some(Connection {
        handle,
        _proxy_command: command,
        via,
        ..
    }) = Arc::into_inner(connection)
    {
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        let _ = handle.await;
        drop(command);
        let Some(jump) = via else { break };
        connection = jump;
    }
}

enum FirstHop {
    Socket(BufReader<TcpStream>),
    /// Reached after port knocking; [`port_knock::Heard`] tells whether the
    /// server said anything, so a silent close reads as a closed port.
    Knocked(
        port_knock::Listening<BufReader<TcpStream>>,
        port_knock::Heard,
    ),
    Command(proxy_command::Stream, proxy_command::Process),
}

/// The Host's addresses, as this computer's resolver gives them (never
/// empty). A lookup gets the same time a TCP connect does.
async fn resolve_address(host: &Host) -> Result<Vec<SocketAddr>, ConnectError> {
    let lookup = tokio::net::lookup_host((host.address.as_str(), host.port));
    let found = tokio::time::timeout(CONNECT_TIMEOUT, lookup)
        .await
        .map_err(|_| ConnectError::TimedOut)?
        .map_err(|e| ConnectError::Unreachable(format!("cannot resolve {}: {e}", host.address)))?
        .collect::<Vec<_>>();
    if found.is_empty() {
        return Err(ConnectError::Unreachable(format!(
            "cannot resolve {}: no address found",
            host.address
        )));
    }
    Ok(found)
}

async fn open_tcp_to(target: SocketAddr) -> Result<TcpStream, ConnectError> {
    with_connect_timeout(TcpStream::connect(target)).await
}

async fn with_connect_timeout(
    connect: impl Future<Output = std::io::Result<TcpStream>>,
) -> Result<TcpStream, ConnectError> {
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, connect)
        .await
        .map_err(|_| ConnectError::TimedOut)?
        .map_err(|e| ConnectError::Unreachable(e.to_string()))?;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// The server ended a Connection with an SSH disconnect message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ServerParting {
    /// The SSH disconnect reason code (RFC 4253 §11.1).
    pub(crate) code: u32,
    /// What the server said, as it said it.
    pub(crate) message: String,
}

impl ServerParting {
    /// The server ended it on purpose (an administrator, a policy, too many
    /// sessions), so connecting again on our own would only be refused or
    /// go against it; trouble on the link it reports is worth a retry.
    pub(crate) fn on_purpose(&self) -> bool {
        use russh::Disconnect as D;
        ![
            D::ConnectionLost,
            D::ProtocolError,
            D::KeyExchangeFailed,
            D::Reserved,
            D::MACError,
            D::CompressionError,
        ]
        .into_iter()
        .any(|code| code as u32 == self.code)
    }
}

/// One live, authenticated SSH transport to a Host.
pub struct Connection {
    handle: Handle<ClientHandler>,
    keepalive_rtt: Option<watch::Receiver<Option<Duration>>>,
    health: Arc<health::HealthMonitor>,
    /// Ends the health monitor's timer with the Connection.
    _health_stop: tokio::sync::oneshot::Sender<()>,
    /// Cuts the transport (`ssh::link`).
    cut: Arc<link::LinkCut>,
    /// Set once the server ends the Connection with a disconnect message.
    parting: watch::Receiver<Option<ServerParting>>,
    /// Set when the user ended it ([`Self::disconnect_now`]).
    ended_by_user: AtomicBool,
    endpoint: Arc<Endpoint>,
    authenticated_user: String,
    file_namespace: String,
    /// Ports the server listens on for us, and who gets their connections.
    routes: Routes,
    agent_forwarding: Option<Arc<AgentForwarding>>,
    /// Set while the Host has X11 forwarding on.
    x11: Option<Arc<X11Forwarding>>,
    reconnect_failure_reported: Arc<AtomicBool>,
    /// The server refused the SFTP subsystem on this Connection. Its sshd
    /// keeps the configuration it started with, so it is not asked again.
    sftp_refused: AtomicBool,
    /// The Durable Terminal helper on this Host, once set up, and which
    /// channel reaches it.
    durable: durable::ConnectionDurable,
    /// Which archive tools the Host has, probed once on first use
    /// ([`Self::archive_tools`]).
    archive_tools: tokio::sync::OnceCell<crate::files::ArchiveTools>,
    /// The Jump host's Connection this one is tunnelled through, kept open
    /// for as long as this one is.
    via: Option<Arc<Connection>>,
    _proxy_command: Option<proxy_command::Process>,
    /// How this computer dialed it; `None` behind a Jump host.
    proxy: Option<HostProxy>,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("closed", &self.handle.is_closed())
            .finish()
    }
}

impl Connection {
    /// Which archive tools the Host has. Probed with one command the first
    /// time and kept until this Connection ends; a failed probe is not kept.
    pub async fn archive_tools(&self) -> Result<&crate::files::ArchiveTools, ExecError> {
        self.archive_tools
            .get_or_try_init(|| crate::files::probe_archive_tools(self))
            .await
    }

    /// Compares the requested destination with the settings used to authenticate this transport.
    pub fn matches_target(&self, target: &QuickConnectTarget) -> bool {
        target.matches(
            &self.endpoint.address,
            self.endpoint.port,
            &self.authenticated_user,
        )
    }

    /// The most recent scheduled keepalive's round-trip time and future updates.
    /// Returns no stream when keepalives are disabled for this Connection.
    pub fn watch_keepalive_rtt(&self) -> Option<watch::Receiver<Option<Duration>>> {
        self.keepalive_rtt.clone()
    }

    /// This Connection's health and its changes (`ssh::health`).
    pub fn watch_health(&self) -> watch::Receiver<ConnectionHealth> {
        self.health.watch()
    }

    /// Typed input has waited a while for its echo: sends the next
    /// keepalive now rather than after a quiet keepalive interval, so a
    /// Connection that stopped answering shows as unresponsive sooner. Does
    /// nothing with keepalives off, while a request waits for its answer, or
    /// within `PROBE_GAP` of the last early probe.
    pub fn probe_early(self: &Arc<Self>) {
        if !self.health.take_probe() {
            return;
        }
        let connection = Arc::clone(self);
        tokio::spawn(async move { connection.ping().await });
    }

    /// Sends a request that wants a reply, already counted as sent, and
    /// counts its answer. Answered in order with the keepalives, or never:
    /// the reply channel goes with the session, so this ends with it.
    async fn ping(&self) {
        if self.handle.send_ping().await.is_ok() && !self.is_closed() {
            self.health.answered();
        }
    }

    /// Why the server ended this Connection, once it has: waits up to
    /// `within` after the transport ends for its disconnect message to be
    /// read. `None` when it simply went away (or is still up).
    /// The user ended it with [`Self::disconnect_now`].
    pub(crate) fn ended_by_user(&self) -> bool {
        self.ended_by_user.load(Ordering::SeqCst)
    }

    pub(crate) async fn server_parting(&self, within: Duration) -> Option<ServerParting> {
        let mut parting = self.parting.clone();
        let _ = tokio::time::timeout(within, parting.wait_for(Option::is_some)).await;
        let parted = parting.borrow().clone();
        parted
    }

    /// Probes this Connection while it is suspected lost (`ssh::health`).
    /// Called once it is shared.
    fn watch_over(self: &Arc<Self>) {
        self.health.watch_over(Arc::downgrade(self));
    }

    /// Ends this Connection now, for everything on it, instead of waiting
    /// for the keepalive limit (the user gave up on an unresponsive one).
    /// Its Terminals see it drop but do not reconnect by themselves: they
    /// wait for the user's Reconnect.
    pub async fn disconnect_now(&self) {
        self.ended_by_user.store(true, Ordering::SeqCst);
        let _ = tokio::time::timeout(
            Duration::from_secs(2),
            self.handle
                .disconnect(russh::Disconnect::ByApplication, "", "en"),
        )
        .await;
        // A silent server never takes the goodbye: end it here either way.
        self.cut.cut();
    }

    pub(crate) fn file_namespace(&self) -> &str {
        &self.file_namespace
    }

    /// A byte stream to `host`'s SSH port, opened by this Connection's server
    /// (a `direct-tcpip` channel, like `ssh -J`).
    async fn open_tunnel(
        &self,
        host: &Host,
    ) -> Result<impl AsyncRead + AsyncWrite + Unpin + Send + 'static, ConnectError> {
        tokio::time::timeout(
            CONNECT_TIMEOUT,
            self.open_direct_tcpip(&host.address, host.port, None),
        )
        .await
        .map_err(|_| ConnectError::TimedOut)?
        .map_err(|e| ConnectError::Unreachable(format!("{}:{}: {e}", host.address, host.port)))
    }

    /// A byte stream to `host:port` as this Connection's server sees that
    /// address (a `direct-tcpip` channel). `originator` is the local peer the
    /// stream is opened for, if any.
    pub(crate) async fn open_direct_tcpip(
        &self,
        host: &str,
        port: u16,
        originator: Option<std::net::SocketAddr>,
    ) -> Result<russh::ChannelStream<client::Msg>, russh::Error> {
        let (orig_ip, orig_port) = originator.map_or(("127.0.0.1".to_owned(), 0), |a| {
            (a.ip().to_string(), a.port())
        });
        let channel = self
            .handle
            .channel_open_direct_tcpip(host, u32::from(port), orig_ip, u32::from(orig_port))
            .await?;
        Ok(channel.into_stream())
    }

    /// A byte stream to the Unix socket at `path` on the server (an OpenSSH
    /// `direct-streamlocal@openssh.com` channel). sshd opens the socket as
    /// the authenticated user; servers with `AllowStreamLocalForwarding no`
    /// refuse it with `ChannelOpenFailure`.
    pub(crate) async fn open_direct_streamlocal(
        &self,
        path: &str,
    ) -> Result<russh::Channel<client::Msg>, russh::Error> {
        self.handle.channel_open_direct_streamlocal(path).await
    }

    /// Whether the transport has ended (the server went away, keepalives
    /// failed, ...).
    pub(crate) fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    /// Opens an interactive shell (a remote Terminal) with a PTY of `size`.
    /// The Terminal keeps this Connection alive while it is open.
    pub async fn open_shell<F>(
        self: &Arc<Self>,
        size: TerminalSize,
        mut sink: F,
    ) -> Result<RemoteShell, ConnectError>
    where
        F: FnMut(TerminalEvent) + Send + 'static,
    {
        let (events, mut received) = tokio::sync::mpsc::channel(shell::SHELL_EVENT_QUEUE);
        let shell = self
            .start_shell(size, events, &ShellSetup::default())
            .await?;
        tokio::spawn(async move {
            while let Some(event) = received.recv().await {
                sink(match event {
                    ShellEvent::Output(bytes) => TerminalEvent::Output(bytes),
                    ShellEvent::Missing(missing) => TerminalEvent::OutputGap { missing },
                    ShellEvent::Exit { code } => TerminalEvent::Exit { code },
                    ShellEvent::Lost => TerminalEvent::Exit { code: None },
                });
            }
        });
        Ok(shell)
    }

    /// Like [`open_shell`](Self::open_shell), telling a dropped Connection
    /// apart from the shell ending. Events wait in `events` until taken.
    async fn start_shell(
        self: &Arc<Self>,
        size: TerminalSize,
        events: tokio::sync::mpsc::Sender<ShellEvent>,
        setup: &ShellSetup,
    ) -> Result<RemoteShell, ConnectError> {
        let mut channel = self.handle.channel_open_session().await?;
        if let Some(forwarding) = &self.agent_forwarding {
            forwarding
                .request(&mut channel, self.handle.agent_session_binding())
                .await?;
        }
        let x11 = match &self.x11 {
            Some(x11) => x11.request(&mut channel).await?,
            None => Default::default(),
        };
        shell::start(Arc::clone(self), channel, size, events, setup, x11).await
    }

    /// Opens an SFTP session on this Connection, for a File panel. It keeps
    /// the Connection alive while it is open.
    /// Fails with [`FsError::SftpUnavailable`] once the server refused the
    /// subsystem.
    pub async fn open_sftp(self: &Arc<Self>) -> Result<SftpFs, FsError> {
        if self.sftp_refused.load(Ordering::Relaxed) {
            return Err(FsError::SftpUnavailable);
        }
        let channel = self
            .open_session_channel()
            .await
            .map_err(|e| self.sftp_channel_error(e))?;
        let opened = SftpFs::start(Arc::clone(self), channel).await;
        if matches!(opened, Err(FsError::SftpUnavailable)) {
            log::info!(
                "files hop={} step=sftp result=refused fallback=limited",
                self.endpoint.id
            );
            self.sftp_refused.store(true, Ordering::Relaxed);
        }
        opened
    }

    /// The Host's files for a File panel: an SFTP session, or Limited file
    /// access when the server refused the SFTP subsystem. Any other failure,
    /// a timeout included, is returned as it is.
    pub async fn open_files(self: &Arc<Self>) -> Result<HostFiles, FsError> {
        match self.open_sftp().await {
            Ok(fs) => Ok(HostFiles::Sftp(Box::new(fs))),
            Err(FsError::SftpUnavailable) => {
                Ok(HostFiles::Limited(LimitedFs::new(Arc::clone(self))))
            }
            Err(error) => Err(error),
        }
    }

    pub(crate) fn sftp_channel_error(&self, error: russh::Error) -> FsError {
        match error {
            russh::Error::Disconnect | russh::Error::HUP => FsError::NotConnected,
            russh::Error::SendError | russh::Error::RecvError if self.is_closed() => {
                FsError::NotConnected
            }
            _ => FsError::Protocol(error.to_string()),
        }
    }

    pub(crate) async fn open_session_channel(
        &self,
    ) -> Result<russh::Channel<russh::client::Msg>, russh::Error> {
        self.handle.channel_open_session().await
    }
}

struct ClientHandler {
    /// What the server said when it ended the Connection.
    parted: watch::Sender<Option<ServerParting>>,
    routes: Routes,
    keepalive_samples: Option<watch::Sender<Option<Duration>>>,
    health: Arc<health::HealthMonitor>,
    agent_forwarding: Option<Arc<AgentForwarding>>,
    x11: Option<Arc<X11Forwarding>>,
    endpoint: Arc<Endpoint>,
    host_keys: Arc<HostKeys>,
    prompter: Arc<dyn Prompter>,
    /// Why the host key was refused, read back once `connect` fails.
    failure: Arc<Mutex<Option<ConnectError>>>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    fn keepalive_rtt(&mut self, rtt: Duration) {
        self.health.answered();
        if let Some(samples) = &self.keepalive_samples {
            samples.send_replace(Some(rtt));
        }
    }

    fn keepalive_sent(&mut self) {
        self.health.sent();
    }

    async fn disconnected(
        &mut self,
        reason: client::DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        match reason {
            client::DisconnectReason::ReceivedDisconnect(info) => {
                log::info!(
                    "connection hop={} ended by the server code={:?}",
                    self.endpoint.id,
                    info.reason_code
                );
                self.parted.send_replace(Some(ServerParting {
                    code: info.reason_code as u32,
                    message: info.message,
                }));
                Ok(())
            }
            client::DisconnectReason::Error(e) => Err(e),
        }
    }

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        log::info!(
            "connection hop={} step=host-key result=checking",
            self.endpoint.id
        );
        let result = self
            .host_keys
            .verify(&self.endpoint, key, self.prompter.as_ref())
            .await;
        log_hop(&self.endpoint.id, "host-key", &result);
        match result {
            Ok(()) => Ok(true),
            Err(e) => {
                if let Ok(mut failure) = self.failure.lock() {
                    *failure = Some(e);
                }
                Ok(false)
            }
        }
    }

    async fn server_channel_open_agent_forward(
        &mut self,
        channel: russh::Channel<client::Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if let Some(forwarding) = &self.agent_forwarding {
            forwarding.open(channel, reply).await;
        } else {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
        }
        Ok(())
    }

    /// RFC 4254 §6.3.2: refused unless a shell on this Connection asked for
    /// X11 forwarding. russh would accept it.
    async fn server_channel_open_x11(
        &mut self,
        channel: russh::Channel<client::Msg>,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        match &self.x11 {
            Some(x11) => x11.open(channel, reply).await,
            None => {
                reply
                    .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                    .await
            }
        }
        Ok(())
    }

    /// A connection the server accepted on an address and port it listens on
    /// for us goes to that [`RemoteListener`]; with none, it is refused.
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        match self.routes.route(connected_address, connected_port) {
            Some(route) => {
                reply.accept().await;
                let _ = route.send(channel.into_stream());
            }
            None => {
                reply
                    .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                    .await
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::Disconnect;

    fn parting(code: Disconnect) -> ServerParting {
        ServerParting {
            code: code as u32,
            message: String::new(),
        }
    }

    #[test]
    fn a_server_ending_the_connection_on_purpose_is_not_retried() {
        for code in [
            Disconnect::ByApplication,
            Disconnect::HostNotAllowedToConnect,
            Disconnect::ServiceNotAvailable,
            Disconnect::TooManyConnections,
            Disconnect::AuthCancelledByUser,
            Disconnect::NoMoreAuthMethodsAvailable,
            Disconnect::IllegalUserName,
            Disconnect::HostKeyNotVerifiable,
            Disconnect::ProtocolVersionNotSupported,
        ] {
            let name = format!("{code:?}");
            assert!(parting(code).on_purpose(), "{name}");
        }
    }

    #[test]
    fn a_server_reporting_trouble_on_the_link_is_retried() {
        for code in [
            Disconnect::ConnectionLost,
            Disconnect::ProtocolError,
            Disconnect::KeyExchangeFailed,
            Disconnect::MACError,
            Disconnect::CompressionError,
        ] {
            let name = format!("{code:?}");
            assert!(!parting(code).on_purpose(), "{name}");
        }
    }
}
