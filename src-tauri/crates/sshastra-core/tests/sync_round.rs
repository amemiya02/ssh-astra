//! Sync rounds (ADR 0003, "Running sync"): two computers with their own
//! stores in temporary directories share one Sync target folder, change their
//! data in turns and end up with the same data.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::Mutex;

use serde_json::{json, Value};
use sshastra_core::agent::AgentPermission;
use sshastra_core::hosts::{HostAuth, HostDraft, HostId, HostStore};
use sshastra_core::settings::SettingsStore;
use sshastra_core::snippets::{SnippetDraft, SnippetStore};
use sshastra_core::sync::round::{self, Choice, Generations, Keys, LocalData, RoundReport};
use sshastra_core::sync::state::SyncState;
use sshastra_core::sync::target::{FolderTarget, SyncTarget, SYNC_FILE_NAME};
use sshastra_core::sync::{
    ConflictReason, ItemKey, ItemKind, Portability, Snapshot, Stamp, SyncDocument, SyncError,
};
use tempfile::TempDir;

const PASSPHRASE: &str = "a long enough passphrase";

fn draft(name: &str, port: u16) -> HostDraft {
    HostDraft {
        name: name.into(),
        tags: Vec::new(),
        icon: None,
        color: None,
        address: "10.0.0.5".into(),
        port,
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

fn snippet(name: &str, command: &str) -> SnippetDraft {
    SnippetDraft {
        name: name.into(),
        command: command.into(),
        group: None,
        host_ids: Vec::new(),
        send_enter: true,
        steps: Vec::new(),
    }
}

/// One computer's stores, the way the app applies a round's result.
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

struct Computer {
    name: &'static str,
    dir: TempDir,
    stores: Stores,
    target: FolderTarget,
    keys: Keys,
    clock: u64,
}

impl Computer {
    fn new(name: &'static str, folder: &Path) -> Self {
        let dir = TempDir::new().unwrap();
        let open = |file: &str| dir.path().join(file);
        Self {
            stores: Stores {
                hosts: Mutex::new(HostStore::open(open("hosts.json")).unwrap()),
                snippets: Mutex::new(SnippetStore::open(open("snippets.json")).unwrap()),
                settings: Mutex::new(SettingsStore::open(open("settings.json")).unwrap()),
            },
            name,
            dir,
            target: FolderTarget::new(folder),
            keys: Keys::new(PASSPHRASE),
            clock: 1_764_300_000_000,
        }
    }

    fn state_path(&self) -> std::path::PathBuf {
        self.dir.path().join("sync-state.json")
    }

    async fn sync_choosing(
        &mut self,
        choices: &HashMap<ItemKey, Choice>,
    ) -> Result<RoundReport, SyncError> {
        self.clock += 60_000;
        let stamp = Stamp {
            at: self.clock,
            by: self.name.into(),
        };
        let mut state = SyncState::load(&self.state_path()).unwrap();
        let result = round::run(
            &self.target,
            &self.stores,
            &mut state,
            &mut self.keys,
            choices,
            &stamp,
        )
        .await;
        state.save(&self.state_path()).unwrap();
        result
    }

    async fn sync(&mut self) -> RoundReport {
        self.sync_choosing(&HashMap::new()).await.unwrap()
    }

    fn hosts(&self) -> std::sync::MutexGuard<'_, HostStore> {
        self.stores.hosts.lock().unwrap()
    }

    fn snippets(&self) -> std::sync::MutexGuard<'_, SnippetStore> {
        self.stores.snippets.lock().unwrap()
    }

    fn host_id(&self, name: &str) -> HostId {
        self.hosts()
            .list()
            .iter()
            .find(|host| host.name == name)
            .unwrap()
            .id
            .clone()
    }

    /// The synced data, without stamps.
    fn data(&self) -> BTreeSet<String> {
        let (document, _) = self
            .stores
            .snapshot(&Stamp {
                at: 0,
                by: String::new(),
            })
            .unwrap();
        document
            .items
            .into_iter()
            .map(|item| format!("{:?}:{}={}", item.kind, item.id, item.value))
            .collect()
    }
}

fn shared_folder() -> TempDir {
    TempDir::new().unwrap()
}

#[tokio::test]
async fn two_computers_changing_data_in_turns_end_up_with_the_same_data() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    let mut laptop = Computer::new("Laptop", folder.path());

    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    studio
        .snippets()
        .upsert(None, snippet("disk", "df -h"))
        .unwrap();
    studio.sync().await;
    laptop.hosts().upsert(None, draft("db", 5432)).unwrap();
    laptop.sync().await;
    studio.sync().await;
    assert_eq!(studio.data(), laptop.data());
    assert_eq!(laptop.hosts().list().len(), 2);

    // An edit there, a deletion here, a new Snippet on both.
    let web = laptop.host_id("web");
    laptop
        .hosts()
        .upsert(Some(web.clone()), draft("web", 2222))
        .unwrap();
    laptop
        .snippets()
        .upsert(None, snippet("load", "uptime"))
        .unwrap();
    let db = studio.host_id("db");
    studio.hosts().delete(&db).unwrap();
    studio
        .snippets()
        .upsert(None, snippet("mem", "free -m"))
        .unwrap();
    laptop.sync().await;
    studio.sync().await;
    laptop.sync().await;

    assert_eq!(studio.data(), laptop.data());
    assert_eq!(studio.hosts().get(&web).unwrap().port, 2222);
    assert!(laptop.hosts().get(&db).is_none());
    assert_eq!(laptop.snippets().list().len(), 3);
}

#[tokio::test]
async fn local_host_fields_and_local_settings_stay_on_each_computer() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    let mut laptop = Computer::new("Laptop", folder.path());
    let mut web = draft("web", 22);
    web.agent_access = AgentPermission::Approval;
    studio.hosts().upsert(None, web).unwrap();
    {
        let mut settings = studio.stores.settings.lock().unwrap();
        settings
            .set("terminal", json!({ "fontSize": 15, "localShell": "zsh" }))
            .unwrap();
        settings.set("recentHosts", json!(["x"])).unwrap();
    }
    laptop
        .stores
        .settings
        .lock()
        .unwrap()
        .set("terminal", json!({ "fontSize": 12, "localShell": "fish" }))
        .unwrap();
    // A setting both sides hold differently takes the target's value.
    studio.sync().await;
    laptop.sync().await;

    let laptop_settings = laptop.stores.settings.lock().unwrap();
    let terminal = &laptop_settings.sections()["terminal"];
    assert_eq!(terminal["fontSize"], json!(15));
    assert_eq!(terminal["localShell"], json!("fish"));
    assert!(laptop_settings.sections().get("recentHosts").is_none());
    drop(laptop_settings);
    let id = studio.host_id("web");
    assert_eq!(
        laptop.hosts().get(&id).unwrap().agent_access,
        AgentPermission::Off
    );
    assert_eq!(
        studio.hosts().get(&id).unwrap().agent_access,
        AgentPermission::Approval
    );
}

#[tokio::test]
async fn the_same_item_changed_on_both_computers_waits_for_the_user() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    let mut laptop = Computer::new("Laptop", folder.path());
    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    studio.sync().await;
    laptop.sync().await;
    let web = studio.host_id("web");

    studio
        .hosts()
        .upsert(Some(web.clone()), draft("web", 2200))
        .unwrap();
    studio.sync().await;
    laptop
        .hosts()
        .upsert(Some(web.clone()), draft("web", 2201))
        .unwrap();
    let report = laptop.sync().await;

    let key = ItemKey {
        kind: ItemKind::Host,
        id: web.to_string(),
    };
    assert_eq!(report.conflicts.len(), 1);
    assert_eq!(report.conflicts[0].key, key);
    assert_eq!(report.conflicts[0].reason, ConflictReason::BothChanged);
    // Each keeps its own value meanwhile, round after round.
    assert_eq!(laptop.hosts().get(&web).unwrap().port, 2201);
    assert_eq!(laptop.sync().await.conflicts.len(), 1);
    studio.sync().await;
    assert_eq!(studio.hosts().get(&web).unwrap().port, 2200);

    // Keeping this computer's value writes it, and the other side takes it.
    let keep = HashMap::from([(key, Choice::Local)]);
    let report = laptop.sync_choosing(&keep).await.unwrap();
    assert!(report.conflicts.is_empty());
    studio.sync().await;
    assert_eq!(studio.hosts().get(&web).unwrap().port, 2201);
    assert_eq!(studio.data(), laptop.data());
}

#[tokio::test]
async fn keeping_the_other_computers_value_applies_it_here() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    let mut laptop = Computer::new("Laptop", folder.path());
    studio
        .snippets()
        .upsert(None, snippet("disk", "df -h"))
        .unwrap();
    studio.sync().await;
    laptop.sync().await;
    let id = laptop.snippets().list()[0].id.clone();

    // Deleted on the laptop, edited on the studio.
    laptop.snippets().delete(&id).unwrap();
    laptop.sync().await;
    studio
        .snippets()
        .upsert(Some(id.clone()), snippet("disk", "df -hT"))
        .unwrap();
    let report = studio.sync().await;
    assert_eq!(report.conflicts[0].reason, ConflictReason::DeletedThere);

    let key = report.conflicts[0].key.clone();
    let take = HashMap::from([(key, Choice::Remote)]);
    studio.sync_choosing(&take).await.unwrap();
    assert!(studio.snippets().list().is_empty());
    laptop.sync().await;
    assert_eq!(studio.data(), laptop.data());
}

#[tokio::test]
async fn a_round_with_nothing_new_writes_nothing() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    assert!(studio.sync().await.wrote);
    let before = std::fs::read(folder.path().join(SYNC_FILE_NAME)).unwrap();
    let report = studio.sync().await;
    assert!(!report.wrote);
    assert_eq!(
        std::fs::read(folder.path().join(SYNC_FILE_NAME)).unwrap(),
        before
    );
}

#[tokio::test]
async fn a_wrong_passphrase_changes_nothing() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    studio.sync().await;
    let mut laptop = Computer::new("Laptop", folder.path());
    laptop.keys = Keys::new("another passphrase");
    laptop.hosts().upsert(None, draft("db", 22)).unwrap();

    let result = laptop.sync_choosing(&HashMap::new()).await;
    assert!(matches!(result, Err(SyncError::WrongPassphrase)));
    assert_eq!(laptop.hosts().list().len(), 1);
    let state = SyncState::load(&laptop.state_path()).unwrap();
    assert_eq!(state.last_error.as_deref(), Some("wrongPassphrase"));
}

#[tokio::test]
async fn a_conflicted_copy_left_by_the_folder_service_is_merged_in() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    let mut laptop = Computer::new("Laptop", folder.path());
    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    studio.sync().await;
    laptop.sync().await;

    // Both write against the same revision; the folder service keeps the
    // laptop's file as a conflicted copy.
    let main = folder.path().join(SYNC_FILE_NAME);
    let before = std::fs::read(&main).unwrap();
    laptop.hosts().upsert(None, draft("db", 22)).unwrap();
    laptop.sync().await;
    let laptops = std::fs::read(&main).unwrap();
    std::fs::write(&main, &before).unwrap();
    std::fs::write(
        folder
            .path()
            .join("sshastra-sync (Laptop's conflicted copy).sshastra-backup"),
        laptops,
    )
    .unwrap();
    studio
        .snippets()
        .upsert(None, snippet("disk", "df -h"))
        .unwrap();
    studio.sync().await;
    laptop.sync().await;

    assert_eq!(studio.data(), laptop.data());
    assert_eq!(studio.hosts().list().len(), 2);
    let names: Vec<String> = std::fs::read_dir(folder.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, vec![SYNC_FILE_NAME.to_owned()]);
}

#[tokio::test]
async fn a_store_changed_during_the_round_is_not_overwritten() {
    /// Stores that change once, right after the round looked at them.
    struct Busy {
        inner: Stores,
        changed: Mutex<bool>,
    }
    impl LocalData for Busy {
        fn snapshot(&self, stamp: &Stamp) -> Result<(SyncDocument, Generations), SyncError> {
            self.inner.snapshot(stamp)
        }
        fn apply(&self, document: &SyncDocument, since: &Generations) -> Result<bool, SyncError> {
            let mut changed = self.changed.lock().unwrap();
            if !*changed {
                *changed = true;
                self.inner
                    .snippets
                    .lock()
                    .unwrap()
                    .upsert(None, snippet("late", "true"))
                    .unwrap();
            }
            self.inner.apply(document, since)
        }
    }
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    studio.sync().await;
    let laptop = Computer::new("Laptop", folder.path());
    let busy = Busy {
        inner: laptop.stores,
        changed: Mutex::new(false),
    };
    let mut state = SyncState::default();
    let mut keys = Keys::new(PASSPHRASE);
    let stamp = Stamp {
        at: 1_764_400_000_000,
        by: "Laptop".into(),
    };
    round::run(
        &FolderTarget::new(folder.path()),
        &busy,
        &mut state,
        &mut keys,
        &HashMap::new(),
        &stamp,
    )
    .await
    .unwrap();
    let snippets: Vec<String> = busy
        .inner
        .snippets
        .lock()
        .unwrap()
        .list()
        .iter()
        .map(|s| s.draft.name.clone())
        .collect();
    assert_eq!(snippets, vec!["late".to_owned()]);
    assert_eq!(busy.inner.hosts.lock().unwrap().list().len(), 1);
    // The late Snippet reached the target too.
    let file = FolderTarget::new(folder.path())
        .read()
        .await
        .unwrap()
        .unwrap();
    let document = SyncDocument::from_json(
        &sshastra_core::sync::container::open(PASSPHRASE, &file.bytes).unwrap(),
    )
    .unwrap();
    assert!(document
        .items
        .iter()
        .any(|item| item.value.get("name") == Some(&Value::from("late"))));
}

#[tokio::test]
async fn the_passphrase_reaches_no_file_a_round_writes() {
    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    studio.sync().await;
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    for dir in [folder.path(), studio.dir.path()] {
        for entry in std::fs::read_dir(dir).unwrap() {
            files.push(entry.unwrap().path());
        }
    }
    assert!(files.iter().any(|f| f.ends_with("sync-state.json")));
    for file in files {
        let bytes = std::fs::read(&file).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains(PASSPHRASE), "{}", file.display());
        if file.starts_with(folder.path()) {
            assert!(!text.contains("web"), "{} is not encrypted", file.display());
        }
    }
}

#[tokio::test]
async fn a5_3_failed_or_conflicted_target_write_leaves_local_stores_and_base_untouched() {
    use sshastra_core::sync::target::{Revision, SyncTargetError, Versioned};
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FailOnceTarget {
        inner: FolderTarget,
        failures_left: AtomicUsize,
        conflict: bool,
    }

    impl SyncTarget for FailOnceTarget {
        fn read(
            &self,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Versioned>, SyncTargetError>> + Send + '_>>
        {
            self.inner.read()
        }
        fn write<'a>(
            &'a self,
            bytes: &'a [u8],
            expected: Option<&'a Revision>,
        ) -> Pin<Box<dyn Future<Output = Result<Revision, SyncTargetError>> + Send + 'a>> {
            if self.failures_left.load(Ordering::SeqCst) > 0 {
                self.failures_left.fetch_sub(1, Ordering::SeqCst);
                let err = if self.conflict {
                    SyncTargetError::Conflict
                } else {
                    SyncTargetError::Unreachable("simulated outage".into())
                };
                return Box::pin(async move { Err(err) });
            }
            self.inner.write(bytes, expected)
        }
    }

    let folder = shared_folder();
    let mut studio = Computer::new("Studio", folder.path());
    let mut laptop = Computer::new("Laptop", folder.path());
    studio.hosts().upsert(None, draft("web", 22)).unwrap();
    studio.sync().await;
    laptop.sync().await;
    let web = studio.host_id("web");

    // Studio edits `web` to port 2222; Laptop adds a new snippet `disk`.
    studio
        .hosts()
        .upsert(Some(web.clone()), draft("web", 2222))
        .unwrap();
    studio.sync().await;
    laptop
        .snippets()
        .upsert(None, snippet("disk", "df -h"))
        .unwrap();

    // 1. A target write failure (network outage) must leave Laptop's local `web` at port 22
    //    (not prematurely updated to 2222) and `state.base()` intact.
    let failing = FailOnceTarget {
        inner: FolderTarget::new(folder.path()),
        failures_left: AtomicUsize::new(1),
        conflict: false,
    };
    let mut state = SyncState::load(&laptop.state_path()).unwrap();
    let base_before = state.base();
    let stamp = Stamp {
        at: laptop.clock + 60_000,
        by: "Laptop".into(),
    };
    let err = round::run(
        &failing,
        &laptop.stores,
        &mut state,
        &mut laptop.keys,
        &HashMap::new(),
        &stamp,
    )
    .await;
    assert!(matches!(
        err,
        Err(SyncError::Target(SyncTargetError::Unreachable(_)))
    ));
    assert_eq!(laptop.hosts().get(&web).unwrap().port, 22);
    assert_eq!(state.base(), base_before);

    // Meanwhile Studio changes `web` AGAIN to port 2223. Because Laptop never partially
    // committed 2222 locally, retrying Laptop's sync converges to 2223 with ZERO conflicts!
    studio
        .hosts()
        .upsert(Some(web.clone()), draft("web", 2223))
        .unwrap();
    studio.sync().await;

    // 2. A write conflict on attempt 1 also retries cleanly without partial local mutation.
    let conflict_once = FailOnceTarget {
        inner: FolderTarget::new(folder.path()),
        failures_left: AtomicUsize::new(1),
        conflict: true,
    };
    let report = round::run(
        &conflict_once,
        &laptop.stores,
        &mut state,
        &mut laptop.keys,
        &HashMap::new(),
        &stamp,
    )
    .await
    .unwrap();
    assert!(report.conflicts.is_empty());
    assert!(report.applied);
    assert!(report.wrote);
    assert_eq!(laptop.hosts().get(&web).unwrap().port, 2223);
    assert_eq!(laptop.snippets().list().len(), 1);
}
