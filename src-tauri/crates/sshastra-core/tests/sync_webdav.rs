//! The WebDAV Sync target (ADR 0003, "Sync targets") against Apache httpd
//! with mod_dav in Docker (`webdav` in `tests/sshd/docker-compose.yml`): one
//! file written with `If-Match` / `If-None-Match`, so a writer that lost a
//! race gets a conflict, and each failure with its own kind.

mod support;

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use sshastra_core::credentials::{CredentialKind, CredentialVault, MemoryVault};
use sshastra_core::hosts::{HostAuth, HostDraft, HostStore};
use sshastra_core::settings::SettingsStore;
use sshastra_core::snippets::SnippetStore;
use sshastra_core::ssh::BoxFuture;
use sshastra_core::sync::round::{self, Generations, Keys, LocalData};
use sshastra_core::sync::state::SyncState;
use sshastra_core::sync::target::{Revision, SyncTarget, SyncTargetError, Versioned, WebDavTarget};
use sshastra_core::sync::{Portability, Snapshot, Stamp, SyncDocument, SyncError};
use tempfile::TempDir;
use tokio::sync::Notify;

/// A fresh, empty collection under the server's `/dav/`, so tests never see
/// each other's files.
async fn collection(base: &str) -> String {
    let url = format!("{base}/{}", uuid::Uuid::new_v4().simple());
    // This client is built before any WebDavTarget, which installs the
    // crypto provider the app's TLS stack leaves to its user.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let status = reqwest::Client::new()
        .request(
            reqwest::Method::from_bytes(b"MKCOL").unwrap(),
            format!("{url}/"),
        )
        .basic_auth(support::USER, Some(support::PASSWORD))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(status.as_u16(), 201, "MKCOL {url}");
    url
}

fn target(url: &str) -> WebDavTarget {
    WebDavTarget::new(url, support::USER, Some(support::PASSWORD)).unwrap()
}

#[tokio::test]
async fn a_write_against_an_old_etag_is_a_conflict_and_changes_nothing() {
    let Some(dav) = support::webdav() else { return };
    let url = collection(&dav.http).await;
    let one = target(&url);
    let two = target(&url);
    assert!(one.read().await.unwrap().is_none());

    one.write(b"first", None).await.unwrap();
    let first = two.read().await.unwrap().unwrap();
    assert_eq!(first.bytes, b"first");
    assert!(first.others.is_empty());
    two.write(b"second", Some(&first.revision)).await.unwrap();

    assert!(matches!(
        one.write(b"stale", Some(&first.revision)).await,
        Err(SyncTargetError::Conflict)
    ));
    assert!(matches!(
        one.write(b"stale", None).await,
        Err(SyncTargetError::Conflict)
    ));
    let read = one.read().await.unwrap().unwrap();
    assert_eq!(read.bytes, b"second");
    // Written with the revision just read, it goes through.
    one.write(b"third", Some(&read.revision)).await.unwrap();
    assert_eq!(two.read().await.unwrap().unwrap().bytes, b"third");
}

#[tokio::test]
async fn a_missing_collection_is_not_found() {
    let Some(dav) = support::webdav() else { return };
    let gone = target(&format!(
        "{}/gone-{}",
        dav.http,
        uuid::Uuid::new_v4().simple()
    ));
    assert!(matches!(gone.read().await, Err(SyncTargetError::NotFound)));
    assert!(matches!(
        gone.write(b"x", None).await,
        Err(SyncTargetError::NotFound)
    ));
}

#[tokio::test]
async fn a_wrong_or_missing_password_is_unauthorized() {
    let Some(dav) = support::webdav() else { return };
    let url = collection(&dav.http).await;
    for password in [Some("wrong password"), None] {
        let target = WebDavTarget::new(&url, support::USER, password).unwrap();
        assert!(matches!(
            target.read().await,
            Err(SyncTargetError::Unauthorized)
        ));
        assert!(matches!(
            target.write(b"x", None).await,
            Err(SyncTargetError::Unauthorized)
        ));
    }
}

#[tokio::test]
async fn an_untrusted_certificate_is_a_certificate_error() {
    let Some(dav) = support::webdav() else { return };
    let target = target(&format!("{}/any", dav.https));
    assert!(matches!(
        target.read().await,
        Err(SyncTargetError::Certificate)
    ));
    assert!(matches!(
        target.write(b"x", None).await,
        Err(SyncTargetError::Certificate)
    ));
}

#[test]
fn only_http_and_https_urls_are_accepted() {
    for url in ["ftp://example.com/dav", "not a url", "file:///tmp"] {
        assert!(
            WebDavTarget::new(url, "", None).is_err(),
            "{url} was accepted"
        );
    }
    WebDavTarget::new("https://example.com/remote.php/dav/files/me/", "me", None).unwrap();
}

const PASSPHRASE: &str = "a long enough passphrase";

fn draft(name: &str) -> HostDraft {
    HostDraft {
        name: name.into(),
        tags: Vec::new(),
        icon: None,
        color: None,
        address: "10.0.0.5".into(),
        port: 22,
        user: "deploy".into(),
        auth: HostAuth::Auto,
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
        durable_terminal: false,
        in_terminal_downloads: Default::default(),
        notes: String::new(),
        elevated_files: false,
        port_knock: None,
        terminal: Default::default(),
    }
}

/// One computer's stores, applied the way the app applies a round.
struct Stores {
    hosts: Mutex<HostStore>,
    snippets: Mutex<SnippetStore>,
    settings: Mutex<SettingsStore>,
}

impl LocalData for Stores {
    fn snapshot(&self, stamp: &Stamp) -> Result<(SyncDocument, Generations), SyncError> {
        let hosts = self.hosts.lock().unwrap();
        let snippets = self.snippets.lock().unwrap();
        let settings = self.settings.lock().unwrap();
        let document = SyncDocument::build(
            Snapshot {
                groups: hosts.groups(),
                hosts: hosts.list(),
                snippets: snippets.list(),
                settings: settings.sections(),
            },
            stamp,
        );
        let generations = Generations {
            hosts: hosts.generation(),
            snippets: snippets.generation(),
            settings: settings.generation(),
        };
        Ok((document, generations))
    }

    fn apply(&self, document: &SyncDocument, since: &Generations) -> Result<bool, SyncError> {
        let data = document.data()?;
        let mut hosts = self.hosts.lock().unwrap();
        let mut snippets = self.snippets.lock().unwrap();
        let mut settings = self.settings.lock().unwrap();
        if hosts.generation() != since.hosts
            || snippets.generation() != since.snippets
            || settings.generation() != since.settings
        {
            return Ok(false);
        }
        hosts.replace_synced(data.groups, data.hosts).unwrap();
        snippets.replace_synced(data.snippets).unwrap();
        let sections = Portability::table().sections_to_write(
            settings.sections(),
            &data.settings,
            &data.triggers,
        );
        for (section, value) in sections {
            settings.set(&section, value).unwrap();
        }
        Ok(true)
    }
}

/// A computer whose WebDAV password is in its (test) keychain and whose
/// `sync` section names the target, as the app keeps them.
struct Computer {
    name: &'static str,
    dir: TempDir,
    stores: Stores,
    vault: MemoryVault,
    keys: Keys,
    clock: u64,
}

impl Computer {
    fn new(name: &'static str, url: &str) -> Self {
        let dir = TempDir::new().unwrap();
        let open = |file: &str| dir.path().join(file);
        let mut settings = SettingsStore::open(open("settings.json")).unwrap();
        settings
            .set(
                "sync",
                serde_json::json!({
                    "enabled": true,
                    "target": { "kind": "webdav", "url": url, "username": support::USER },
                }),
            )
            .unwrap();
        let vault = MemoryVault::default();
        vault
            .set(
                &CredentialKind::sync_owner(),
                CredentialKind::SyncTargetPassword,
                support::PASSWORD,
            )
            .unwrap();
        Self {
            stores: Stores {
                hosts: Mutex::new(HostStore::open(open("hosts.json")).unwrap()),
                snippets: Mutex::new(SnippetStore::open(open("snippets.json")).unwrap()),
                settings: Mutex::new(settings),
            },
            name,
            dir,
            vault,
            keys: Keys::new(PASSPHRASE),
            clock: 1_764_300_000_000,
        }
    }

    /// The target as the app opens it: the URL and user name from the
    /// `sync` section, the password from the keychain.
    fn target(&self) -> WebDavTarget {
        let settings = self.stores.settings.lock().unwrap();
        let target = &settings.sections()["sync"]["target"];
        let password = self
            .vault
            .get(
                &CredentialKind::sync_owner(),
                CredentialKind::SyncTargetPassword,
            )
            .unwrap();
        WebDavTarget::new(
            target["url"].as_str().unwrap(),
            target["username"].as_str().unwrap(),
            password.as_deref(),
        )
        .unwrap()
    }

    async fn sync_with(&mut self, target: &dyn SyncTarget) {
        self.clock += 60_000;
        let stamp = Stamp {
            at: self.clock,
            by: self.name.into(),
        };
        let path = self.dir.path().join("sync-state.json");
        let mut state = SyncState::load(&path).unwrap();
        let result = round::run(
            target,
            &self.stores,
            &mut state,
            &mut self.keys,
            &HashMap::new(),
            &stamp,
        )
        .await;
        state.save(&path).unwrap();
        result.unwrap();
    }

    async fn sync(&mut self) {
        let target = self.target();
        self.sync_with(&target).await;
    }

    fn add_host(&self, name: &str) {
        self.stores
            .hosts
            .lock()
            .unwrap()
            .upsert(None, draft(name))
            .unwrap();
    }

    fn host_names(&self) -> BTreeSet<String> {
        let hosts = self.stores.hosts.lock().unwrap();
        hosts.list().iter().map(|host| host.name.clone()).collect()
    }
}

fn names(list: &[&str]) -> BTreeSet<String> {
    list.iter().map(|name| (*name).to_owned()).collect()
}

#[tokio::test]
async fn two_computers_sync_through_webdav() {
    let Some(dav) = support::webdav() else { return };
    let url = collection(&dav.http).await;
    let mut studio = Computer::new("Studio", &url);
    let mut laptop = Computer::new("Laptop", &url);

    studio.add_host("web");
    studio.sync().await;
    laptop.add_host("db");
    laptop.sync().await;
    studio.sync().await;

    assert_eq!(studio.host_names(), names(&["web", "db"]));
    assert_eq!(laptop.host_names(), names(&["web", "db"]));

    // Neither the password nor the passphrase reaches a file of either
    // computer, and the target holds only the encrypted sync file.
    for computer in [&studio, &laptop] {
        for entry in std::fs::read_dir(computer.dir.path()).unwrap() {
            let path = entry.unwrap().path();
            let text = String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into_owned();
            assert!(!text.contains(support::PASSWORD), "{}", path.display());
            assert!(!text.contains(PASSPHRASE), "{}", path.display());
        }
    }
    let file = studio.target().read().await.unwrap().unwrap();
    let text = String::from_utf8_lossy(&file.bytes);
    assert!(!text.contains("web") && !text.contains(support::PASSWORD));
}

/// Holds this computer's first write until another computer's round has
/// written, and counts the conflicts the server answered.
struct LosesTheRace {
    inner: WebDavTarget,
    other_wrote: Notify,
    first_write: AtomicUsize,
    conflicts: AtomicUsize,
}

impl SyncTarget for LosesTheRace {
    fn read(&self) -> BoxFuture<'_, Result<Option<Versioned>, SyncTargetError>> {
        self.inner.read()
    }

    fn write<'a>(
        &'a self,
        bytes: &'a [u8],
        expected: Option<&'a Revision>,
    ) -> BoxFuture<'a, Result<Revision, SyncTargetError>> {
        Box::pin(async move {
            if self.first_write.fetch_add(1, Ordering::SeqCst) == 0 {
                self.other_wrote.notified().await;
            }
            let result = self.inner.write(bytes, expected).await;
            if matches!(result, Err(SyncTargetError::Conflict)) {
                self.conflicts.fetch_add(1, Ordering::SeqCst);
            }
            result
        })
    }
}

#[tokio::test]
async fn a_computer_that_loses_a_write_race_gets_a_conflict_and_merges_again() {
    let Some(dav) = support::webdav() else { return };
    let url = collection(&dav.http).await;
    let mut studio = Computer::new("Studio", &url);
    let mut laptop = Computer::new("Laptop", &url);
    studio.add_host("web");
    studio.sync().await;
    laptop.sync().await;

    // Both change something and sync at once; the laptop's write waits
    // until the studio's round has written, so it is sent against the
    // revision the laptop read before.
    studio.add_host("studio-only");
    laptop.add_host("laptop-only");
    let racing = LosesTheRace {
        inner: laptop.target(),
        other_wrote: Notify::new(),
        first_write: AtomicUsize::new(0),
        conflicts: AtomicUsize::new(0),
    };
    let studio_round = async {
        studio.sync().await;
        racing.other_wrote.notify_one();
    };
    tokio::join!(studio_round, laptop.sync_with(&racing));

    assert_eq!(racing.conflicts.load(Ordering::SeqCst), 1);
    studio.sync().await;
    let all = names(&["web", "studio-only", "laptop-only"]);
    assert_eq!(laptop.host_names(), all);
    assert_eq!(studio.host_names(), all);
}
