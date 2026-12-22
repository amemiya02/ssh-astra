//! Shared harness for integration tests against real OpenSSH servers in
//! Docker (`tests/sshd/docker-compose.yml`).
//!
//! ```ignore
//! mod support;
//! let Some(sshd) = support::sshd(support::Service::Ssh) else { return };
//! ```
//!
//! `SSHASTRA_DOCKER_TESTS` controls what happens:
//! - unset / `auto`: start the containers if Docker works, else skip (the test
//!   returns early and prints why).
//! - `require`: fail instead of skipping (CI on Linux).
//! - `skip`: never touch Docker.
//!
//! Containers are started once per test binary and left running so reruns are
//! fast. Each checkout gets its own Compose project and image tag
//! ([`project`]), so parallel worktrees never clobber each other's services.
//! Stop them with `docker compose -p <project> down` (`docker compose ls`
//! lists the `sshastra-it-*` projects).
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use sshastra_core::known_hosts::HostKey;

pub const USER: &str = "tester";
pub const PASSWORD: &str = "testpass";
/// A user whose login shell is zsh (same password), for ShellIntegration tests.
pub const ZSH_USER: &str = "zester";
/// A user whose login shell is fish (same password), for ShellIntegration tests.
pub const FISH_USER: &str = "fester";
/// May run anything through `sudo` after typing its password
/// ([`SUDO_PASSWORD`]), for Elevated file access.
pub const SUDO_USER: &str = "sudoer";
/// [`SUDO_USER`]'s login and `sudo` password: a marker that secret
/// exclusion tests look for in files, logs and vaults.
pub const SUDO_PASSWORD: &str = "test-sudo-password-marker";
/// May run only the Host's `sftp-server` through `sudo`, without a password;
/// login shell zsh.
pub const NOPASSWD_USER: &str = "nopasswd";

/// A login on the `kbdint` service that answers keyboard-interactive with
/// its password ([`PASSWORD`]) and then a verification code (one of the
/// scratch codes [`Sshd::write_one_time_codes`] wrote).
pub const OTP_USER: &str = "otpster";

/// A login (shell dash, same password) sshd refuses X11 forwarding.
pub const NO_X11_USER: &str = "dashuser";

/// The TCP echo server (`echo` in `tests/sshd/docker-compose.yml`) as the
/// sshd servers on the public network see it: every byte sent comes back.
pub const ECHO: (&str, u16) = ("echo", 7777);

/// A service in `tests/sshd/docker-compose.yml` reachable from the tests.
#[derive(Debug, Clone, Copy)]
pub enum Service {
    /// The plain target.
    Ssh,
    /// A Jump host that can also reach `internal:22`.
    Jump,
    /// Accepts public keys only.
    KeyOnly,
    /// Accepts only certificates issued by the integration test CA.
    Certificate,
    /// Accepts only the `id_ed25519` fixture and limits authentication to two tries.
    LimitedAuth,
    /// Offers only legacy key exchange, host-key and cipher algorithms.
    Legacy,
    /// Offers both modern and legacy algorithms and logs what was negotiated.
    Mixed,
    /// Keyboard-interactive (PAM asks for the password), alone or after a
    /// public key; no password method.
    KbdInt,
    /// A target nothing else connects to, so a test can count the TCP
    /// connections it sees. Tests using it must not run concurrently.
    Counted,
    /// A target for tests that kill or freeze the server to drop Connections.
    /// Tests using it must not run concurrently.
    Flaky,
    /// Accepts TCP but never speaks SSH (no banner).
    Silent,
    /// Refuses `direct-streamlocal` channels (`AllowStreamLocalForwarding no`).
    NoStreamLocal,
    /// Has no SFTP subsystem (Limited file access).
    NoSftp,
    /// Port 22 reaches sshd only right after the knocks [`Sshd::knock_ports`]
    /// (in that order). Tests using it must not run concurrently.
    Knock,
}

impl Service {
    fn name(self) -> &'static str {
        match self {
            Service::Ssh => "ssh",
            Service::Jump => "jump",
            Service::KeyOnly => "keyonly",
            Service::Certificate => "certificate",
            Service::LimitedAuth => "limitedauth",
            Service::Legacy => "legacy",
            Service::Mixed => "mixed",
            Service::KbdInt => "kbdint",
            Service::Counted => "counted",
            Service::Flaky => "flaky",
            Service::Silent => "silent",
            Service::NoStreamLocal => "nostreamlocal",
            Service::NoSftp => "nosftp",
            Service::Knock => "knock",
        }
    }
}

/// How to reach one running OpenSSH server.
#[derive(Debug, Clone)]
pub struct Sshd {
    pub service: Service,
    pub host: String,
    pub port: u16,
    pub user: &'static str,
    pub password: &'static str,
    /// The key the server presents (fixture in `tests/sshd/`).
    pub host_key: HostKey,
}

fn core_dir() -> PathBuf {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    if env!("CARGO_PKG_NAME") == "sshastra-core" {
        manifest.to_path_buf()
    } else {
        manifest.join("crates/sshastra-core")
    }
}

pub fn sshd_dir() -> PathBuf {
    core_dir().join("tests/sshd")
}

/// The server for `service`, starting the containers if needed. `None` means
/// Docker is unavailable and the calling test should return early.
pub fn sshd(service: Service) -> Option<Sshd> {
    if !services_started() {
        return None;
    }
    let (host, port) = published_port(service.name(), 22);
    let host_key_file = match service {
        Service::Legacy => "ssh_host_rsa_key.pub",
        _ => "ssh_host_ed25519_key.pub",
    };
    let host_key = std::fs::read_to_string(sshd_dir().join(host_key_file)).unwrap();

    Some(Sshd {
        service,
        host,
        port,
        user: USER,
        password: PASSWORD,
        host_key: HostKey::from_openssh(&host_key).unwrap(),
    })
}

/// A test-only key or certificate fixture in `tests/sshd/keys/`.
pub fn key(name: &str) -> PathBuf {
    sshd_dir().join("keys").join(name)
}

/// The passphrase of `key("id_ed25519_passphrase")`.
pub const KEY_PASSPHRASE: &str = "testphrase";

/// The Compose project (and image tag prefix) for this checkout:
/// `$SSHASTRA_IT_PROJECT` if set, else `sshastra-it-<hash of the checkout
/// path>`.
pub fn project() -> String {
    if let Ok(name) = std::env::var("SSHASTRA_IT_PROJECT") {
        if !name.trim().is_empty() {
            return name.trim().to_owned();
        }
    }
    // FNV-1a: stable across toolchains, unlike `DefaultHasher`.
    let hash = core_dir()
        .to_string_lossy()
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
        });
    format!("sshastra-it-{:08x}", hash as u32)
}

impl Sshd {
    pub fn logs(&self) -> String {
        compose(&["logs", "--no-color", self.service.name()])
            .unwrap_or_else(|e| panic!("cannot read {}'s logs: {e}", self.service.name()))
    }

    /// How many exec requests sshd started for the fixture user.
    pub fn command_sessions(&self) -> usize {
        self.logs()
            .lines()
            .filter(|line| line.contains("Starting session: command for tester "))
            .count()
    }

    /// How many established TCP connections the server has on port 22, as
    /// its kernel sees them (`/proc/net/tcp{,6}` inside the container).
    pub fn established_connections(&self) -> usize {
        let tables = compose(&[
            "exec",
            "-T",
            self.service.name(),
            "cat",
            "/proc/net/tcp",
            "/proc/net/tcp6",
        ])
        .unwrap_or_else(|e| panic!("cannot read {}'s sockets: {e}", self.service.name()));
        tables
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace();
                let local = fields.nth(1)?;
                let state = fields.nth(1)?;
                Some((local, state))
            })
            // Local port 22 (hex 0016), state 01 = ESTABLISHED.
            .filter(|(local, state)| local.ends_with(":0016") && *state == "01")
            .count()
    }
}

impl Sshd {
    /// Runs a `bash` script inside the server's container as `tester` (to
    /// set up files a test needs) and returns its stdout.
    pub fn run_as_tester(&self, script: &str) -> String {
        compose(&[
            "exec",
            "-T",
            "-u",
            "tester",
            self.service.name(),
            "bash",
            "-c",
            script,
        ])
        .unwrap_or_else(|e| panic!("script failed on {}: {e}", self.service.name()))
    }
}

impl Sshd {
    /// Runs a `bash` script inside the server's container as root (to check
    /// or clean up root-owned files) and returns its stdout.
    pub fn run_as_root(&self, script: &str) -> String {
        compose(&["exec", "-T", self.service.name(), "bash", "-c", script])
            .unwrap_or_else(|e| panic!("script failed on {}: {e}", self.service.name()))
    }

    /// A new root-owned folder under `parent` (a test's scratch directory)
    /// that tester may only look into: `hello.txt` (0640, unreadable to
    /// tester) and `docs/readme.txt`. For checks that a change is refused,
    /// so none of them is ever tried on the shared `/srv/files`.
    pub fn locked_folder(&self, parent: &str) -> String {
        // No uuid: the app crate's tests include this module too.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = format!(
            "{parent}/locked-{}-{nanos}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        self.run_as_root(&format!(
            "mkdir -p '{path}/docs' && echo hi > '{path}/hello.txt' && chmod 640 '{path}/hello.txt' \
             && echo doc > '{path}/docs/readme.txt' && chmod 755 '{path}' '{path}/docs'"
        ));
        path
    }
}

impl Sshd {
    /// Gives [`OTP_USER`] a fresh secret file whose verification codes are
    /// `codes` (8 digits each, each accepted once).
    pub fn write_one_time_codes(&self, codes: &[&str]) {
        let mut file = String::from("JBSWY3DPEHPK3PXP\n\" TOTP_AUTH\n");
        for code in codes {
            assert!(code.len() == 8 && code.bytes().all(|b| b.is_ascii_digit()));
            file.push_str(code);
            file.push('\n');
        }
        let script = format!(
            "umask 077 && printf '%s' '{file}' > /etc/otp/{OTP_USER}.new && mv /etc/otp/{OTP_USER}.new /etc/otp/{OTP_USER}"
        );
        self.run_as_root(&script);
    }
}

impl Sshd {
    /// Kills the server's per-connection processes, so every Connection to
    /// it drops at once (as when the server restarts or the network resets).
    pub fn drop_connections(&self) {
        self.drop_connections_for(USER);
    }

    pub fn drop_connections_for(&self, user: &str) {
        let script = r#"for p in /proc/[0-9]*; do
            case "$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)" in
                "sshd: $1"*) kill -9 "${p#/proc/}" 2>/dev/null ;;
            esac
        done; true"#;
        compose(&[
            "exec",
            "-T",
            self.service.name(),
            "bash",
            "-c",
            script,
            "bash",
            user,
        ])
        .unwrap_or_else(|e| panic!("cannot drop {}'s connections: {e}", self.service.name()));
    }

    /// Freezes the server: its connections stay open but nothing answers,
    /// as when the network silently goes away. Undo with [`Self::unpause`].
    pub fn pause(&self) {
        compose(&["pause", self.service.name()])
            .unwrap_or_else(|e| panic!("cannot pause {}: {e}", self.service.name()));
    }

    pub fn unpause(&self) {
        compose(&["unpause", self.service.name()])
            .unwrap_or_else(|e| panic!("cannot unpause {}: {e}", self.service.name()));
    }
}

fn services_started() -> bool {
    let mode = std::env::var("SSHASTRA_DOCKER_TESTS").unwrap_or_default();
    if mode == "skip" {
        return false;
    }
    static STARTED: OnceLock<Result<(), String>> = OnceLock::new();
    if let Err(why) = STARTED.get_or_init(compose_up) {
        if mode == "require" {
            panic!("SSHASTRA_DOCKER_TESTS=require but the test sshd is unavailable: {why}");
        }
        eprintln!("skipping Docker integration test: {why}");
        return false;
    }
    true
}

impl Sshd {
    /// The `knock` service's sequence as published on this machine: TCP,
    /// UDP, TCP, in the order it must be knocked.
    pub fn knock_ports(&self) -> [(u16, &'static str); 3] {
        let published = |port: u16, protocol: &'static str| {
            let text = compose(&[
                "port",
                "--protocol",
                protocol,
                self.service.name(),
                &port.to_string(),
            ])
            .unwrap_or_else(|e| panic!("no published port for knock:{port}/{protocol}: {e}"));
            let (_, port) = text.trim().rsplit_once(':').unwrap();
            (port.parse().unwrap(), protocol)
        };
        [
            published(7001, "tcp"),
            published(7002, "udp"),
            published(7003, "tcp"),
        ]
    }
}

fn published_port(service: &str, port: u16) -> (String, u16) {
    let published = compose(&["port", service, &port.to_string()])
        .unwrap_or_else(|e| panic!("no published port for {service}:{port}: {e}"));
    let (host, port) = published
        .trim()
        .rsplit_once(':')
        .unwrap_or_else(|| panic!("unexpected `docker compose port` output: {published}"));
    (host.to_owned(), port.parse().unwrap())
}

pub const PROXY_TARGET: &str = "proxy-target.test";
pub const PROXY_USER: &str = "proxy-fixture";
pub const PROXY_PASSWORD: &str = "outbound-proxy-test-secret";

pub struct OutboundProxy;

pub fn outbound_proxy() -> Option<OutboundProxy> {
    services_started().then_some(OutboundProxy)
}

impl OutboundProxy {
    pub fn config(
        &self,
        kind: sshastra_core::proxy::ProxyKind,
        auth: bool,
    ) -> sshastra_core::proxy::ProxyConfig {
        use sshastra_core::proxy::{ProxyConfig, ProxyKind};
        let port = match kind {
            ProxyKind::Socks5 => 1080,
            ProxyKind::HttpConnect => 3128,
        } + u16::from(auth);
        let (address, port) = published_port("proxy", port);
        ProxyConfig {
            kind,
            address,
            port,
            username: auth.then(|| PROXY_USER.to_owned()),
        }
    }
}

/// The WebDAV server (`webdav` in `tests/sshd/docker-compose.yml`): a
/// collection `/dav/` behind Basic auth ([`USER`] / [`PASSWORD`]).
pub struct WebDav {
    /// `http://127.0.0.1:<port>/dav`
    pub http: String,
    /// The same over HTTPS with an untrusted self-signed certificate.
    pub https: String,
}

pub fn webdav() -> Option<WebDav> {
    if !services_started() {
        return None;
    }
    let url = |scheme: &str, port: u16| {
        let (host, port) = published_port("webdav", port);
        format!("{scheme}://{host}:{port}/dav")
    };
    Some(WebDav {
        http: url("http", 80),
        https: url("https", 443),
    })
}

fn compose_up() -> Result<(), String> {
    compose(&["up", "--detach", "--build", "--wait", "--quiet-pull"]).map(drop)
}

fn compose(args: &[&str]) -> Result<String, String> {
    let file = sshd_dir().join("docker-compose.yml");
    let project = project();
    // The compose file names its image `${SSHASTRA_IT_PROJECT}-sshd`.
    let output = Command::new("docker")
        .env("SSHASTRA_IT_PROJECT", &project)
        .arg("compose")
        .arg("--project-name")
        .arg(&project)
        .arg("--file")
        .arg(&file)
        .args(args)
        .output()
        .map_err(|e| format!("cannot run docker: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!(
            "`docker compose {}` failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}
